import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import yauzl from "yauzl";
import { createExtractorFromFile, type FileHeader } from "node-unrar-js";
import type { AuthorRole, Engram, SourcePlatform, Synapse } from "../types.js";
import type { PartitionedLedger } from "../ledger/store.js";
import type { CortexIndex } from "../index/sqlite.js";
import { normalizeSlug, normalizeTags, sourceTag } from "./adapters/shared.js";
import { hasSystemReadmeFrontmatter } from "../workers/tier2-indexers.js";
import { scrubSecrets } from "./scrubber.js";
import { withoutSecrets } from "../secrets.js";

export type ExportProvider =
  | "auto"
  | "chatgpt"
  | "claude"
  | "gemini"
  | "grok"
  | "deepseek"
  | "perplexity"
  | "takeout-html"
  | "markdown";

export type ResolvedProvider = Exclude<ExportProvider, "auto">;
export type ArchiveType = "zip" | "rar" | "json" | "html" | "md" | "txt";

export const MAX_ENTRY_BYTES = 50 * 1024 * 1024; // 50 MB per text entry
export const MAX_TOTAL_ARCHIVE_BYTES = 150 * 1024 * 1024; // 150 MB aggregate budget per archive
export const MAX_DECOMPRESSION_RATIO = 100; // 100:1 zip-bomb abort
export const RATIO_MIN_UNCOMPRESSED_BYTES = 64 * 1024; // avoid false positives on tiny files

export const TEXT_EXTENSIONS = new Set([".json", ".html", ".htm", ".md", ".markdown", ".txt"]);
export const SKIP_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico", ".bmp", ".tiff", ".tif", ".avif", ".heic",
  ".mp3", ".wav", ".ogg", ".m4a", ".flac", ".aac", ".opus",
  ".mp4", ".mov", ".webm", ".avi", ".mkv", ".wmv", ".flv",
  ".pdf", ".bin", ".exe", ".dll", ".so", ".dylib", ".wasm",
  ".woff", ".woff2", ".ttf", ".otf", ".eot",
  ".zip", ".rar", ".7z", ".tar", ".gz", ".bz2", ".xz", ".tgz",
  ".db", ".sqlite", ".sqlite3", ".parquet", ".pyc", ".class",
]);

export interface NormalizedMessage {
  source_platform: SourcePlatform;
  source_app: string;
  provider: ResolvedProvider;
  source_conversation_id: string | null;
  source_message_id?: string | null;
  title: string;
  author_role: AuthorRole;
  content: string;
  created_at: string;
  project_slug: string | null;
  tags: string[];
}

export interface QuarantineRecord {
  ts: string;
  archive: string;
  entry: string;
  reason: string;
  detail: string;
}

export interface IngestReport {
  platform: SourcePlatform;
  provider: ResolvedProvider;
  archive_type: ArchiveType;
  ingested: Engram[];
  skipped_duplicates: number;
  quarantined: number;
  quarantine_reasons: Record<string, number>;
  secrets_scrubbed: number;
  by_role: Record<AuthorRole, number>;
}

export interface IngestExportOptions {
  project_slug?: string | null;
  cortexHome?: string;
  index?: CortexIndex;
  onEngram?: (engram: Engram) => void;
  maxEntryBytes?: number;
  maxTotalBytes?: number;
  maxRatio?: number;
}

interface ExtractedFile {
  name: string;
  text: string;
}

interface QuarantineSink {
  record(entry: string, reason: string, detail: string): void;
  count: number;
  reasons: Record<string, number>;
}

function createQuarantineSink(archivePath: string, cortexHome: string): QuarantineSink {
  const reasons: Record<string, number> = {};
  let count = 0;
  return {
    get count() { return count; },
    reasons,
    record(entry: string, reason: string, detail: string): void {
      count++;
      reasons[reason] = (reasons[reason] ?? 0) + 1;
      try {
        const qDir = join(cortexHome, "_astral", "queues");
        mkdirSync(qDir, { recursive: true });
        const rec: QuarantineRecord = {
          ts: new Date().toISOString(),
          archive: scrubSecrets(archivePath).scrubbed,
          entry: scrubSecrets(entry).scrubbed,
          reason,
          detail: scrubSecrets(detail).scrubbed,
        };
        appendFileSync(join(qDir, "quarantine.jsonl"), JSON.stringify(rec) + "\n", "utf8");
      } catch {
        // Never crash ingestion if quarantine log write fails
      }
    },
  };
}

export function checkUnsafePath(entryName: string): string | null {
  if (!entryName) return "empty entry name";
  if (entryName.includes("\0")) return "null byte in entry path";
  if (/^[a-zA-Z]:/.test(entryName)) return "drive-letter prefix in entry path";
  if (entryName.startsWith("/") || entryName.startsWith("\\")) return "absolute entry path";
  const segments = entryName.split(/[\\/]+/);
  if (segments.some((s) => s === "..")) return "parent directory traversal segment";
  return null;
}

function isRatioExceeded(uncompressed: number, compressed: number, maxRatio: number, isCompressed: boolean): boolean {
  if (compressed <= 0) {
    return isCompressed && uncompressed > RATIO_MIN_UNCOMPRESSED_BYTES;
  }
  if (uncompressed <= RATIO_MIN_UNCOMPRESSED_BYTES) return false;
  if (!isCompressed && uncompressed <= compressed) return false;
  return uncompressed / compressed > maxRatio;
}

function isSkippedOrNonText(entryName: string): boolean {
  const ext = extname(entryName).toLowerCase();
  if (SKIP_EXTENSIONS.has(ext)) return true;
  return !TEXT_EXTENSIONS.has(ext);
}

function sha256Hex16(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function sanitizeIdPart(raw: string | null | undefined, fallback: string): string {
  const clean = (raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return clean || fallback;
}

function mapRole(raw: string | undefined | null): AuthorRole {
  const r = (raw ?? "").toLowerCase().trim();
  if (r === "user" || r === "human" || r === "self" || r === "author" || r === "request" || r === "me" || r === "you" || r === "prompt" || r === "question") {
    return "self";
  }
  if (
    r === "assistant" || r === "model" || r === "ai" || r === "response" ||
    r === "claude" || r === "gemini" || r === "chatgpt" || r === "grok" ||
    r === "deepseek" || r === "perplexity" || r === "bot" || r === "answer"
  ) {
    return "ai";
  }
  return "other";
}

const MAX_DATE_MS = 8.64e15;

function toEpochMs(ts: unknown): number {
  if (typeof ts === "number" && Number.isFinite(ts)) {
    const ms = ts < 1e12 ? ts * 1000 : ts;
    return Number.isFinite(ms) && Math.abs(ms) <= MAX_DATE_MS ? ms : 0;
  }
  if (typeof ts === "string" && ts.trim()) {
    const parsed = Date.parse(ts);
    if (!Number.isNaN(parsed) && Math.abs(parsed) <= MAX_DATE_MS) return parsed;
  }
  return 0;
}

function toIso(ts: unknown): string {
  if (typeof ts === "number" && Number.isFinite(ts)) {
    const ms = ts < 1e12 ? ts * 1000 : ts;
    if (Number.isFinite(ms) && Math.abs(ms) <= MAX_DATE_MS) {
      const d = new Date(ms);
      if (!Number.isNaN(d.getTime())) return d.toISOString();
    }
    return new Date().toISOString();
  }
  if (typeof ts === "string" && ts.trim()) {
    const d = new Date(ts);
    if (!Number.isNaN(d.getTime()) && Math.abs(d.getTime()) <= MAX_DATE_MS) return d.toISOString();
  }
  return new Date().toISOString();
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n: string) => {
      const code = Number(n);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, h: string) => {
      const code = parseInt(h, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    });
}

function stripHtmlToText(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(script|style|noscript)[^>]*>[\s\S]*?<\/\1>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .replace(/[ \t]{2,}/g, " "),
  ).trim();
}

function extractTextParts(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const rec = part as Record<string, unknown>;
          if (rec.type === "thinking" || rec.type === "THINK") return "";
          if (typeof rec.text === "string") return rec.text;
          if (typeof rec.content === "string") return rec.content;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n")
      .trim();
  }
  if (content && typeof content === "object") {
    const rec = content as Record<string, unknown>;
    if (Array.isArray(rec.parts)) return extractTextParts(rec.parts);
    if (typeof rec.text === "string") return rec.text.trim();
  }
  return "";
}

function asArray(data: unknown, keys: string[] = ["conversations", "threads", "activity", "data"]): unknown[] {
  if (Array.isArray(data)) return data;
  if (data && typeof data === "object") {
    const rec = data as Record<string, unknown>;
    for (const k of keys) {
      if (Array.isArray(rec[k])) return rec[k] as unknown[];
    }
    return [data];
  }
  return [];
}

export function parseChatGptExport(data: unknown, projectSlug: string | null = null): NormalizedMessage[] {
  const convs = asArray(data, ["conversations"]);
  const out: NormalizedMessage[] = [];
  for (const conv of convs) {
    if (!conv || typeof conv !== "object") continue;
    const c = conv as Record<string, unknown>;
    const title = typeof c.title === "string" && c.title.trim() ? c.title.trim() : "ChatGPT Conversation";
    const convId = typeof c.id === "string" ? c.id : (typeof c.conversation_id === "string" ? c.conversation_id : null);

    // Variant A: ChatGPT mapping tree
    if (c.mapping && typeof c.mapping === "object") {
      const mapping = c.mapping as Record<string, Record<string, unknown>>;
      const nodes = Object.values(mapping)
        .map((n) => n?.message as Record<string, unknown> | undefined)
        .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === "object"));
      nodes.sort((a, b) => Number(a.create_time ?? 0) - Number(b.create_time ?? 0));

      for (const msg of nodes) {
        const author = msg.author as Record<string, unknown> | undefined;
        const role = mapRole(typeof author?.role === "string" ? author.role : "other");
        const text = extractTextParts(msg.content);
        if (!text) continue;
        out.push({
          source_platform: "chatgpt",
          source_app: "chatgpt-export",
          provider: "chatgpt",
          source_conversation_id: convId,
          source_message_id: typeof msg.id === "string" ? msg.id : null,
          title,
          author_role: role,
          content: text,
          created_at: toIso(msg.create_time ?? c.create_time),
          project_slug: projectSlug,
          tags: ["chatgpt"],
        });
      }
      continue;
    }

    // Variant B: flat messages[] array
    if (Array.isArray(c.messages)) {
      for (const rawMsg of c.messages) {
        if (!rawMsg || typeof rawMsg !== "object") continue;
        const m = rawMsg as Record<string, unknown>;
        const roleRaw = typeof m.role === "string"
          ? m.role
          : (m.author && typeof m.author === "object" && typeof (m.author as Record<string, unknown>).role === "string"
            ? String((m.author as Record<string, unknown>).role)
            : "other");
        const text = extractTextParts(m.content ?? m.text);
        if (!text) continue;
        out.push({
          source_platform: "chatgpt",
          source_app: "chatgpt-export",
          provider: "chatgpt",
          source_conversation_id: convId,
          source_message_id: typeof m.id === "string" ? m.id : null,
          title,
          author_role: mapRole(roleRaw),
          content: text,
          created_at: toIso(m.create_time ?? m.created_at ?? c.create_time),
          project_slug: projectSlug,
          tags: ["chatgpt"],
        });
      }
    }
  }
  return out;
}

export function parseClaudeExport(data: unknown, projectSlug: string | null = null): NormalizedMessage[] {
  const convs = asArray(data, ["conversations"]);
  const out: NormalizedMessage[] = [];
  for (const conv of convs) {
    if (!conv || typeof conv !== "object") continue;
    const c = conv as Record<string, unknown>;
    const title = typeof c.name === "string" && c.name.trim() ? c.name.trim() : "Claude Conversation";
    const convId = typeof c.uuid === "string" ? c.uuid : (typeof c.id === "string" ? c.id : null);
    const msgs = Array.isArray(c.chat_messages) ? c.chat_messages : [];

    for (const rawMsg of msgs) {
      if (!rawMsg || typeof rawMsg !== "object") continue;
      const m = rawMsg as Record<string, unknown>;
      const role = mapRole(typeof m.sender === "string" ? m.sender : "other");
      let text = typeof m.text === "string" ? m.text.trim() : "";
      if (!text && m.content !== undefined) text = extractTextParts(m.content);
      if (!text) continue;
      out.push({
        source_platform: "claude",
        source_app: "claude-export",
        provider: "claude",
        source_conversation_id: convId,
        source_message_id: typeof m.uuid === "string" ? m.uuid : (typeof m.id === "string" ? m.id : null),
        title,
        author_role: role,
        content: text,
        created_at: toIso(m.created_at ?? c.created_at),
        project_slug: projectSlug,
        tags: ["claude"],
      });
    }
  }
  return out;
}

export function parseGeminiExport(data: unknown, projectSlug: string | null = null): NormalizedMessage[] {
  const items = asArray(data, ["conversations", "activity"]);
  const out: NormalizedMessage[] = [];

  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;

    // Format A: Structured Gemini conversations with messages[]
    if (Array.isArray(row.messages)) {
      const title = typeof row.title === "string" && row.title.trim() ? row.title.trim() : "Gemini Conversation";
      const convId = typeof row.id === "string" ? row.id : null;
      for (const rawMsg of row.messages) {
        if (!rawMsg || typeof rawMsg !== "object") continue;
        const m = rawMsg as Record<string, unknown>;
        const role = mapRole(typeof m.role === "string" ? m.role : (typeof m.author === "string" ? m.author : "other"));
        const text = extractTextParts(m.text ?? m.content);
        if (!text) continue;
        out.push({
          source_platform: "gemini",
          source_app: "gemini-export",
          provider: "gemini",
          source_conversation_id: convId,
          source_message_id: typeof m.id === "string" ? m.id : null,
          title,
          author_role: role,
          content: text,
          created_at: toIso(m.timestamp ?? m.created_at ?? row.time),
          project_slug: projectSlug,
          tags: ["gemini"],
        });
      }
      continue;
    }

    // Format B: Google Takeout MyActivity.json entries
    const title = typeof row.title === "string" ? row.title.replace(/^Prompted\s+/i, "").trim() : "Gemini Activity";
    const time = toIso(row.time);
    const convId = typeof row.id === "string" ? row.id : null;
    const prompt = typeof row.prompt === "string"
      ? row.prompt.trim()
      : (typeof row.title === "string" ? row.title.replace(/^Prompted\s+/i, "").trim() : "");
    if (prompt) {
      out.push({
        source_platform: "gemini",
        source_app: "gemini-export",
        provider: "gemini",
        source_conversation_id: convId,
        title: title || "Gemini Activity",
        author_role: "self",
        content: prompt,
        created_at: time,
        project_slug: projectSlug,
        tags: ["gemini"],
      });
    }
    const response = typeof row.response === "string"
      ? row.response.trim()
      : (Array.isArray(row.safeHtmlItem) && row.safeHtmlItem[0] && typeof (row.safeHtmlItem[0] as Record<string, unknown>).html === "string"
        ? stripHtmlToText(String((row.safeHtmlItem[0] as Record<string, unknown>).html))
        : "");
    if (response) {
      out.push({
        source_platform: "gemini",
        source_app: "gemini-export",
        provider: "gemini",
        source_conversation_id: convId,
        title: title || "Gemini Activity",
        author_role: "ai",
        content: response,
        created_at: time,
        project_slug: projectSlug,
        tags: ["gemini"],
      });
    }
  }
  return out;
}

export function parseGrokExport(data: unknown, projectSlug: string | null = null): NormalizedMessage[] {
  const items = asArray(data, ["conversations"]);
  const out: NormalizedMessage[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const convMeta = (row.conversation && typeof row.conversation === "object"
      ? row.conversation
      : row) as Record<string, unknown>;
    const convId = typeof convMeta.id === "string" ? convMeta.id : null;
    const title = typeof convMeta.title === "string" && convMeta.title.trim() ? convMeta.title.trim() : "Grok Conversation";
    const responses = Array.isArray(row.responses)
      ? row.responses
      : (Array.isArray(row.messages) ? row.messages : []);

    for (const rawEntry of responses) {
      if (!rawEntry || typeof rawEntry !== "object") continue;
      const e = rawEntry as Record<string, unknown>;
      const resp = (e.response && typeof e.response === "object" ? e.response : e) as Record<string, unknown>;
      const sender = typeof resp.sender === "string"
        ? resp.sender
        : (typeof resp.role === "string" ? resp.role : "other");
      const text = extractTextParts(resp.message ?? resp.text ?? resp.content);
      if (!text) continue;
      out.push({
        source_platform: "local",
        source_app: "grok",
        provider: "grok",
        source_conversation_id: convId,
        source_message_id: typeof resp._id === "string" ? resp._id : (typeof resp.id === "string" ? resp.id : null),
        title,
        author_role: mapRole(sender),
        content: text,
        created_at: toIso(resp.create_time ?? resp.created_at ?? convMeta.create_time),
        project_slug: projectSlug,
        tags: ["grok"],
      });
    }
  }
  return out;
}

export function parseDeepSeekExport(data: unknown, projectSlug: string | null = null): NormalizedMessage[] {
  const convs = asArray(data, ["conversations"]);
  const out: NormalizedMessage[] = [];
  for (const conv of convs) {
    if (!conv || typeof conv !== "object") continue;
    const c = conv as Record<string, unknown>;
    const convId = typeof c.id === "string" ? c.id : null;
    const title = typeof c.title === "string" && c.title.trim() ? c.title.trim() : "DeepSeek Conversation";

    if (c.mapping && typeof c.mapping === "object") {
      const mapping = c.mapping as Record<string, Record<string, unknown>>;
      const nodes = Object.values(mapping)
        .map((n) => n?.message as Record<string, unknown> | undefined)
        .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === "object"));
      nodes.sort((a, b) => toEpochMs(a.inserted_at ?? a.create_time) - toEpochMs(b.inserted_at ?? b.create_time));

      for (const msg of nodes) {
        const ts = toIso(msg.inserted_at ?? msg.create_time ?? c.inserted_at);
        if (Array.isArray(msg.fragments)) {
          let fragSeq = 0;
          const msgIdBase = typeof msg.id === "string" || typeof msg.id === "number" ? String(msg.id) : null;
          for (const rawFrag of msg.fragments) {
            if (!rawFrag || typeof rawFrag !== "object") continue;
            const frag = rawFrag as Record<string, unknown>;
            const fragType = typeof frag.type === "string" ? frag.type.toUpperCase() : "";
            if (fragType === "THINK") continue;
            const text = typeof frag.content === "string" ? frag.content.trim() : "";
            if (!text) continue;
            const role = fragType === "REQUEST" ? "self" : fragType === "RESPONSE" ? "ai" : mapRole(typeof msg.role === "string" ? msg.role : "other");
            out.push({
              source_platform: "local",
              source_app: "deepseek",
              provider: "deepseek",
              source_conversation_id: convId,
              source_message_id: msgIdBase ? `${msgIdBase}-f${fragSeq}` : null,
              title,
              author_role: role,
              content: text,
              created_at: ts,
              project_slug: projectSlug,
              tags: ["deepseek"],
            });
            fragSeq++;
          }
          continue;
        }
        const text = extractTextParts(msg.content ?? msg.text);
        if (!text) continue;
        out.push({
          source_platform: "local",
          source_app: "deepseek",
          provider: "deepseek",
          source_conversation_id: convId,
          title,
          author_role: mapRole(typeof msg.role === "string" ? msg.role : "other"),
          content: text,
          created_at: ts,
          project_slug: projectSlug,
          tags: ["deepseek"],
        });
      }
      continue;
    }

    if (Array.isArray(c.messages)) {
      for (const rawMsg of c.messages) {
        if (!rawMsg || typeof rawMsg !== "object") continue;
        const m = rawMsg as Record<string, unknown>;
        const text = extractTextParts(m.fragments ?? m.content ?? m.text);
        if (!text) continue;
        out.push({
          source_platform: "local",
          source_app: "deepseek",
          provider: "deepseek",
          source_conversation_id: convId,
          title,
          author_role: mapRole(typeof m.role === "string" ? m.role : "other"),
          content: text,
          created_at: toIso(m.inserted_at ?? m.created_at ?? c.inserted_at),
          project_slug: projectSlug,
          tags: ["deepseek"],
        });
      }
    }
  }
  return out;
}

export function parsePerplexityExport(data: unknown, projectSlug: string | null = null): NormalizedMessage[] {
  const threads = asArray(data, ["threads", "conversations"]);
  const out: NormalizedMessage[] = [];
  for (const rawThread of threads) {
    if (!rawThread || typeof rawThread !== "object") continue;
    const t = rawThread as Record<string, unknown>;
    const convId = typeof t.uuid === "string" ? t.uuid : (typeof t.id === "string" ? t.id : null);
    const title = typeof t.title === "string" && t.title.trim()
      ? t.title.trim()
      : (typeof t.query === "string" && t.query.trim() ? t.query.trim().slice(0, 120) : "Perplexity Thread");
    const baseTime = toIso(t.created_at ?? t.updated_at);

    const pushPair = (query: unknown, answer: unknown, ts: unknown) => {
      const q = typeof query === "string" ? query.trim() : "";
      const a = typeof answer === "string" ? answer.trim() : extractTextParts(answer);
      const when = toIso(ts ?? baseTime);
      if (q) {
        out.push({
          source_platform: "local",
          source_app: "perplexity",
          provider: "perplexity",
          source_conversation_id: convId,
          title,
          author_role: "self",
          content: q,
          created_at: when,
          project_slug: projectSlug,
          tags: ["perplexity"],
        });
      }
      if (a) {
        out.push({
          source_platform: "local",
          source_app: "perplexity",
          provider: "perplexity",
          source_conversation_id: convId,
          title,
          author_role: "ai",
          content: a,
          created_at: when,
          project_slug: projectSlug,
          tags: ["perplexity"],
        });
      }
    };

    if (typeof t.query === "string" || typeof t.answer === "string") {
      pushPair(t.query, t.answer, t.created_at ?? t.updated_at);
    }

    if (Array.isArray(t.entries)) {
      for (const rawEntry of t.entries) {
        if (!rawEntry || typeof rawEntry !== "object") continue;
        const e = rawEntry as Record<string, unknown>;
        pushPair(e.query ?? e.query_str, e.answer ?? e.text ?? e.blocks, e.created_at ?? e.updated_at);
      }
    }

    if (Array.isArray(t.messages)) {
      for (const rawMsg of t.messages) {
        if (!rawMsg || typeof rawMsg !== "object") continue;
        const m = rawMsg as Record<string, unknown>;
        const text = extractTextParts(m.content ?? m.text);
        if (!text) continue;
        out.push({
          source_platform: "local",
          source_app: "perplexity",
          provider: "perplexity",
          source_conversation_id: convId,
          title,
          author_role: mapRole(typeof m.role === "string" ? m.role : "other"),
          content: text,
          created_at: toIso(m.created_at ?? baseTime),
          project_slug: projectSlug,
          tags: ["perplexity"],
        });
      }
    }
  }
  return out;
}

const TAKEOUT_DATE_RE = /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2},\s+\d{4}(?:,?\s+\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM)?(?:\s+[A-Z]{2,5})?)?/i;

export function parseTakeoutHtmlExport(
  html: string,
  fileName = "MyActivity.html",
  projectSlug: string | null = null,
): NormalizedMessage[] {
  const sanitized = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript)[^>]*>[\s\S]*?<\/\1>/gi, " ");
  const isGemini = /\b(gemini|bard|gemini apps)\b/i.test(fileName) || /<title[^>]*>[^<]*(gemini|bard)[^<]*<\/title>/i.test(sanitized);
  const platform: SourcePlatform = isGemini ? "gemini" : "local";
  const sourceApp = isGemini ? "google-takeout-gemini" : "google-takeout-html";
  const provider: ResolvedProvider = isGemini ? "gemini" : "takeout-html";

  // Split on Google Takeout card boundaries; fall back to full document body
  const cardMatches = sanitized.split(/<div[^>]+class=["'][^"']*(?:outer-cell|mdl-card)[^"']*["'][^>]*>/i).slice(1);
  const cards = cardMatches.length > 0 ? cardMatches : [sanitized];
  const out: NormalizedMessage[] = [];

  for (let i = 0; i < cards.length; i++) {
    const rawCard = cards[i]!;
    const cellText = stripHtmlToText(rawCard);
    const cardIsGemini = isGemini
      || /products?:\s*gemini(?:\s+apps)?/i.test(cellText)
      || />\s*gemini(?:\s+apps)?\s*</i.test(rawCard);
    if (!cellText || cellText.length < 3) continue;

    const lines = cellText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    // Drop boilerplate header/product label lines if followed by a Prompted/Asked line
    const promptIdx = lines.findIndex((l) => /^(?:Prompted|Asked|Said|Searched for)\s+/i.test(l));
    const dateMatch = cellText.match(TAKEOUT_DATE_RE);
    const createdAt = dateMatch ? toIso(dateMatch[0]) : toIso(undefined);
    const convId = `takeout-${sha256Hex16(`${dateMatch?.[0] ?? ""}:${lines[promptIdx >= 0 ? promptIdx : 0] ?? ""}`)}`;

    if (promptIdx >= 0) {
      const promptLine = lines[promptIdx]!.replace(/^(?:Prompted|Asked|Said|Searched for)\s+/i, "").trim();
      const title = promptLine.slice(0, 120) || "Google Takeout Entry";
      const responseLines = lines.slice(promptIdx + 1).filter((l) => !TAKEOUT_DATE_RE.test(l) && !/^(?:Products?:|Details?:|Why is this here\?)/i.test(l));
      const responseText = responseLines.join("\n").trim();

      if (promptLine) {
        out.push({
          source_platform: cardIsGemini ? "gemini" : platform,
          source_app: cardIsGemini ? "google-takeout-gemini" : sourceApp,
          provider: cardIsGemini ? "gemini" : provider,
          source_conversation_id: convId,
          title,
          author_role: "self",
          content: promptLine,
          created_at: createdAt,
          project_slug: projectSlug,
          tags: [cardIsGemini ? "gemini" : "takeout-html"],
        });
      }
      if (responseText) {
        out.push({
          source_platform: cardIsGemini ? "gemini" : platform,
          source_app: cardIsGemini ? "google-takeout-gemini" : sourceApp,
          provider: cardIsGemini ? "gemini" : provider,
          source_conversation_id: convId,
          title,
          author_role: "ai",
          content: responseText,
          created_at: createdAt,
          project_slug: projectSlug,
          tags: [cardIsGemini ? "gemini" : "takeout-html"],
        });
      }
    } else if (cardMatches.length > 0) {
      const body = lines.filter((l) => !/^(?:Products?:|Details?:|Why is this here\?)/i.test(l)).join("\n").trim();
      if (body) {
        out.push({
          source_platform: cardIsGemini ? "gemini" : platform,
          source_app: cardIsGemini ? "google-takeout-gemini" : sourceApp,
          provider: cardIsGemini ? "gemini" : provider,
          source_conversation_id: convId,
          title: body.slice(0, 120),
          author_role: "self",
          content: body,
          created_at: createdAt,
          project_slug: projectSlug,
          tags: [cardIsGemini ? "gemini" : "takeout-html"],
        });
      }
    }
  }
  return out;
}

const MD_HEADING_TURN_RE = /^#{1,4}\s+(User|Human|Me|You|Prompt|Question|Assistant|AI|Model|Response|Answer|ChatGPT|Claude|Gemini|Grok|DeepSeek|Perplexity|System)\b[:\s—-]*?(.*)$/i;
const MD_BOLD_TURN_RE = /^\*\*(User|Human|Me|You|Prompt|Question|Assistant|AI|Model|Response|Answer|ChatGPT|Claude|Gemini|Grok|DeepSeek|Perplexity|System):?\*\*:?\s*(.*)$/i;

export function parseMarkdownExport(
  markdown: string,
  fileName = "export.md",
  projectSlug: string | null = null,
): NormalizedMessage[] {
  let body = markdown.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  let title = basename(fileName, extname(fileName)) || "Markdown Export";
  let createdAt = new Date().toISOString();

  // Strip optional YAML frontmatter and extract title/date; skip system_readme / index:false notes
  const fm = body.match(/^---\n([\s\S]*?)\n---\n?/);
  if (fm && fm[1]) {
    if (hasSystemReadmeFrontmatter(body)) return [];
    const titleMatch = fm[1].match(/^title:\s*["']?(.+?)["']?\s*$/m);
    if (titleMatch && titleMatch[1]) title = titleMatch[1].trim();
    const dateMatch = fm[1].match(/^(?:date|created|created_at):\s*["']?(.+?)["']?\s*$/m);
    if (dateMatch && dateMatch[1]) createdAt = toIso(dateMatch[1].trim());
    body = body.slice(fm[0].length);
  }

  const lines = body.split("\n");
  const convId = `md-${sha256Hex16(`${fileName}:${title}`)}`;
  const turns: Array<{ role: AuthorRole; text: string[] }> = [];
  let current: { role: AuthorRole; text: string[] } | null = null;
  let sawMarker = false;

  for (const line of lines) {
    const hMatch = line.match(MD_HEADING_TURN_RE);
    const bMatch = !hMatch ? line.match(MD_BOLD_TURN_RE) : null;
    const match = hMatch ?? bMatch;
    if (match) {
      sawMarker = true;
      if (current) turns.push(current);
      const role = mapRole(match[1]);
      const rest = (match[2] ?? "").trim();
      current = { role, text: rest ? [rest] : [] };
      continue;
    }
    if (!sawMarker && /^#\s+/.test(line)) {
      const h1 = line.replace(/^#\s+/, "").trim();
      if (h1) title = h1;
      continue;
    }
    if (current) current.text.push(line);
  }
  if (current) turns.push(current);

  if (sawMarker) {
    const out: NormalizedMessage[] = [];
    for (const t of turns) {
      const content = t.text.join("\n").trim();
      if (!content) continue;
      out.push({
        source_platform: "local",
        source_app: "markdown-export",
        provider: "markdown",
        source_conversation_id: convId,
        title,
        author_role: t.role,
        content,
        created_at: createdAt,
        project_slug: projectSlug,
        tags: ["markdown-export"],
      });
    }
    return out;
  }

  const fallback = body.trim();
  if (!fallback) return [];
  return [{
    source_platform: "local",
    source_app: "markdown-export",
    provider: "markdown",
    source_conversation_id: convId,
    title,
    author_role: "self",
    content: fallback,
    created_at: createdAt,
    project_slug: projectSlug,
    tags: ["markdown-export"],
  }];
}

export function detectJsonProvider(data: unknown, fileName = ""): ResolvedProvider | null {
  const lowerName = fileName.toLowerCase();
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const rec = data as Record<string, unknown>;
    if (Array.isArray(rec.threads)) return "perplexity";
    if (Array.isArray(rec.conversations)) {
      const first = rec.conversations[0] as Record<string, unknown> | undefined;
      if (first && (Array.isArray(first.responses) || first.conversation)) return "grok";
      if (first && Array.isArray(first.chat_messages)) return "claude";
      if (first && first.mapping) {
        const vals = Object.values(first.mapping as Record<string, Record<string, unknown>>);
        if (vals.some((v) => Array.isArray((v?.message as Record<string, unknown> | undefined)?.fragments))) return "deepseek";
        return "chatgpt";
      }
      if (first && (typeof first.query === "string" || typeof first.answer === "string" || Array.isArray(first.entries))) return "perplexity";
      if (lowerName.includes("grok")) return "grok";
      if (lowerName.includes("deepseek")) return "deepseek";
      if (lowerName.includes("perplexity")) return "perplexity";
      if (lowerName.includes("gemini")) return "gemini";
    }
    if (typeof rec.query === "string" && (typeof rec.answer === "string" || Array.isArray(rec.entries))) return "perplexity";
  }

  if (Array.isArray(data) && data.length > 0 && data[0] && typeof data[0] === "object") {
    const first = data[0] as Record<string, unknown>;
    if (Array.isArray(first.chat_messages)) return "claude";
    if (Array.isArray(first.responses) || (first.conversation && typeof first.conversation === "object")) return "grok";
    if (first.mapping && typeof first.mapping === "object") {
      const vals = Object.values(first.mapping as Record<string, Record<string, unknown>>);
      if (vals.some((v) => Array.isArray((v?.message as Record<string, unknown> | undefined)?.fragments))) return "deepseek";
      return "chatgpt";
    }
    if ((typeof first.query === "string" && typeof first.answer === "string") || Array.isArray(first.entries)) return "perplexity";
    if (Array.isArray(first.safeHtmlItem) || (typeof first.title === "string" && /^Prompted\s+/i.test(first.title))) return "gemini";
    if (typeof first.prompt === "string" && typeof first.response === "string") return "gemini";
    if (Array.isArray(first.messages)) {
      if (lowerName.includes("grok")) return "grok";
      if (lowerName.includes("deepseek")) return "deepseek";
      if (lowerName.includes("perplexity")) return "perplexity";
      if (lowerName.includes("gemini")) return "gemini";
      return "chatgpt";
    }
  }

  if (lowerName.includes("grok")) return "grok";
  if (lowerName.includes("deepseek")) return "deepseek";
  if (lowerName.includes("perplexity")) return "perplexity";
  if (lowerName.includes("claude")) return "claude";
  if (lowerName.includes("gemini") || lowerName.includes("myactivity") || lowerName.includes("takeout")) return "gemini";
  if (lowerName.includes("chatgpt") || lowerName.includes("openai")) return "chatgpt";
  return null;
}

function readZipEntryStream(
  zipfile: yauzl.ZipFile,
  entry: yauzl.Entry,
  maxEntryBytes: number,
  remainingTotalBytes: number,
  maxRatio: number,
): Promise<{ text?: string; bytes?: number; quarantine?: { reason: string; detail: string } }> {
  return new Promise((resolve) => {
    const isCompressed = entry.compressionMethod !== 0;
    if (remainingTotalBytes <= 0) {
      resolve({ quarantine: { reason: "archive_too_large", detail: "aggregate archive byte limit exceeded" } });
      return;
    }
    if (entry.uncompressedSize > maxEntryBytes) {
      resolve({ quarantine: { reason: "entry_too_large", detail: `declared ${entry.uncompressedSize} > ${maxEntryBytes} bytes` } });
      return;
    }
    if (entry.uncompressedSize > remainingTotalBytes) {
      resolve({ quarantine: { reason: "archive_too_large", detail: `declared ${entry.uncompressedSize} exceeds remaining archive budget ${remainingTotalBytes} bytes` } });
      return;
    }
    if (isRatioExceeded(entry.uncompressedSize, entry.compressedSize, maxRatio, isCompressed)) {
      const ratioStr = entry.compressedSize > 0 ? `${(entry.uncompressedSize / entry.compressedSize).toFixed(1)}:1` : "inf:1";
      resolve({
        quarantine: {
          reason: "zip_bomb_ratio",
          detail: `declared ratio ${ratioStr} > ${maxRatio}:1`,
        },
      });
      return;
    }
    if (entry.isEncrypted()) {
      resolve({ quarantine: { reason: "encrypted_entry", detail: "entry is encrypted" } });
      return;
    }

    let settled = false;
    const finish = (res: { text?: string; bytes?: number; quarantine?: { reason: string; detail: string } }) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };

    zipfile.openReadStream(entry, (err, stream) => {
      if (err || !stream) {
        finish({ quarantine: { reason: "corrupt_entry", detail: err?.message ?? "failed to open zip entry stream" } });
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;

      stream.on("data", (chunk: Buffer) => {
        if (settled) return;
        total += chunk.length;
        if (total > maxEntryBytes) {
          const result = { quarantine: { reason: "entry_too_large", detail: `streamed > ${maxEntryBytes} bytes` } };
          stream.once("close", () => finish(result));
          stream.destroy();
          if (stream.closed) finish(result);
          return;
        }
        if (total > remainingTotalBytes) {
          const result = { quarantine: { reason: "archive_too_large", detail: `aggregate streamed bytes exceeded remaining budget ${remainingTotalBytes}` } };
          stream.once("close", () => finish(result));
          stream.destroy();
          if (stream.closed) finish(result);
          return;
        }
        if (isRatioExceeded(total, entry.compressedSize, maxRatio, isCompressed)) {
          const ratioStr = entry.compressedSize > 0 ? `${(total / entry.compressedSize).toFixed(1)}:1` : "inf:1";
          const result = {
            quarantine: {
              reason: "zip_bomb_ratio",
              detail: `live ratio ${ratioStr} > ${maxRatio}:1`,
            },
          };
          stream.once("close", () => finish(result));
          stream.destroy();
          if (stream.closed) finish(result);
          return;
        }
        chunks.push(chunk);
      });

      stream.on("error", (streamErr: Error) => {
        finish({ quarantine: { reason: "corrupt_entry", detail: streamErr.message } });
      });

      stream.on("end", () => {
        finish({ text: Buffer.concat(chunks, total).toString("utf8"), bytes: total });
      });
    });
  });
}

async function extractTextFilesFromZip(
  archivePath: string,
  quarantine: QuarantineSink,
  maxEntryBytes: number,
  maxTotalBytes: number,
  maxRatio: number,
): Promise<ExtractedFile[]> {
  return new Promise((resolve) => {
    const files: ExtractedFile[] = [];
    let cumulativeBytes = 0;

    yauzl.open(archivePath, { lazyEntries: true, autoClose: true, validateEntrySizes: false, decodeStrings: false }, (openErr, zipfile) => {
      if (openErr || !zipfile) {
        quarantine.record("*", "corrupt_archive", openErr?.message ?? "unable to open zip archive");
        resolve(files);
        return;
      }

      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve(files);
      };

      zipfile.on("error", (zipErr: Error) => {
        quarantine.record("*", "corrupt_archive", zipErr.message);
        finish();
      });

      zipfile.on("end", () => {
        finish();
      });

      zipfile.on("entry", (entry: yauzl.Entry) => {
        let entryName = "";
        try {
          // Decode ourselves so path-traversal entries quarantine per-entry instead of aborting the archive
          entryName = yauzl.getFileNameLowLevel(entry.generalPurposeBitFlag, entry.fileNameRaw, entry.extraFields, false);
        } catch {
          entryName = entry.fileNameRaw.toString("utf8");
        }

        // Directory entry — skip without reading
        if (/\/$/.test(entryName) || /\\$/.test(entryName)) {
          zipfile.readEntry();
          return;
        }

        // Reject Unix symbolic link entries without reading
        const unixMode = (entry.externalFileAttributes >>> 16) & 0o170000;
        if (unixMode === 0o120000) {
          quarantine.record(entryName, "symlink_entry", "zip entry is a symbolic link");
          zipfile.readEntry();
          return;
        }

        const unsafe = checkUnsafePath(entryName);
        if (unsafe) {
          quarantine.record(entryName, "path_traversal", unsafe);
          zipfile.readEntry();
          return;
        }

        if (isSkippedOrNonText(entryName)) {
          zipfile.readEntry();
          return;
        }

        const remainingBudget = maxTotalBytes - cumulativeBytes;
        readZipEntryStream(zipfile, entry, maxEntryBytes, remainingBudget, maxRatio).then((res) => {
          if (res.quarantine) {
            quarantine.record(entryName, res.quarantine.reason, res.quarantine.detail);
          } else if (res.text !== undefined) {
            cumulativeBytes += res.bytes ?? 0;
            files.push({ name: entryName, text: res.text });
          }
          if (!done) zipfile.readEntry();
        });
      });

      zipfile.readEntry();
    });
  });
}

async function extractTextFilesFromRar(
  archivePath: string,
  quarantine: QuarantineSink,
  maxEntryBytes: number,
  maxTotalBytes: number,
  maxRatio: number,
): Promise<ExtractedFile[]> {
  const files: ExtractedFile[] = [];
  const tempDir = mkdtempSync(join(tmpdir(), "astral-rar-"));
  const safeQueueByName = new Map<string, string[]>();
  const metaBySafe = new Map<string, { original: string; safe: string; packSize: number; isCompressed: boolean }>();
  const extractedOrder: string[] = [];
  let seq = 0;
  let declaredTotalBytes = 0;
  let cumulativeActualBytes = 0;

  const allocateSafeName = (original: string): string => {
    const rawExt = extname(original).toLowerCase();
    const safeExt = TEXT_EXTENSIONS.has(rawExt) ? rawExt : ".txt";
    const safe = `entry_${++seq}_${sha256Hex16(original)}${safeExt}`;
    const q = safeQueueByName.get(original);
    if (q) q.push(safe);
    else safeQueueByName.set(original, [safe]);
    return safe;
  };

  const filenameTransform = (original: string): string => {
    const q = safeQueueByName.get(original);
    const safe = q && q.length > 0 ? q.shift()! : allocateSafeName(original);
    extractedOrder.push(safe);
    return safe;
  };

  try {
    const extractor = await createExtractorFromFile({
      filepath: archivePath,
      targetPath: tempDir,
      filenameTransform,
    });

    const extracted = extractor.extract({
      files: (fh: FileHeader) => {
        if (fh.flags.directory) return false;
        const unsafe = checkUnsafePath(fh.name);
        if (unsafe) {
          quarantine.record(fh.name, "path_traversal", unsafe);
          return false;
        }
        if (isSkippedOrNonText(fh.name)) return false;
        if (fh.flags.encrypted) {
          quarantine.record(fh.name, "encrypted_entry", "rar entry is encrypted");
          return false;
        }
        if (fh.unpSize > maxEntryBytes) {
          quarantine.record(fh.name, "entry_too_large", `declared ${fh.unpSize} > ${maxEntryBytes} bytes`);
          return false;
        }
        if (declaredTotalBytes + fh.unpSize > maxTotalBytes) {
          quarantine.record(fh.name, "archive_too_large", `declared cumulative ${declaredTotalBytes + fh.unpSize} > ${maxTotalBytes} bytes`);
          return false;
        }
        const isCompressed = fh.method !== "Storing";
        if (isRatioExceeded(fh.unpSize, fh.packSize, maxRatio, isCompressed)) {
          const ratioStr = fh.packSize > 0 ? `${(fh.unpSize / fh.packSize).toFixed(1)}:1` : "inf:1";
          quarantine.record(
            fh.name,
            "zip_bomb_ratio",
            `declared ratio ${ratioStr} > ${maxRatio}:1`,
          );
          return false;
        }
        const safe = allocateSafeName(fh.name);
        declaredTotalBytes += fh.unpSize;
        metaBySafe.set(safe, {
          original: fh.name,
          safe,
          packSize: fh.packSize,
          isCompressed,
        });
        return true;
      },
    });

    // Consume generator to completion so node-unrar-js closes archive handles cleanly,
    // checking and unlinking each extracted file incrementally to keep disk & RAM bounded.
    let orderIdx = 0;
    for (const _entry of extracted.files) {
      while (orderIdx < extractedOrder.length) {
        const safe = extractedOrder[orderIdx++]!;
        const meta = metaBySafe.get(safe);
        const outPath = join(tempDir, safe);
        if (!existsSync(outPath)) continue;
        try {
          const actualSize = statSync(outPath).size;
          if (!meta) {
            unlinkSync(outPath);
            continue;
          }
          if (actualSize > maxEntryBytes) {
            quarantine.record(meta.original, "entry_too_large", `extracted ${actualSize} > ${maxEntryBytes} bytes`);
            continue;
          }
          if (cumulativeActualBytes + actualSize > maxTotalBytes) {
            quarantine.record(meta.original, "archive_too_large", `aggregate extracted ${cumulativeActualBytes + actualSize} > ${maxTotalBytes} bytes`);
            continue;
          }
          if (isRatioExceeded(actualSize, meta.packSize, maxRatio, meta.isCompressed)) {
            const ratioStr = meta.packSize > 0 ? `${(actualSize / meta.packSize).toFixed(1)}:1` : "inf:1";
            quarantine.record(
              meta.original,
              "zip_bomb_ratio",
              `actual ratio ${ratioStr} > ${maxRatio}:1`,
            );
            continue;
          }
          cumulativeActualBytes += actualSize;
          files.push({ name: meta.original, text: readFileSync(outPath, "utf8") });
        } finally {
          try { unlinkSync(outPath); } catch { /* ignore */ }
        }
      }
    }
  } catch (err) {
    quarantine.record("*", "corrupt_archive", err instanceof Error ? err.message : String(err));
  } finally {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // best-effort temp cleanup
    }
  }

  return files;
}

async function extractTextFilesFromArchive(
  archivePath: string,
  quarantine: QuarantineSink,
  maxEntryBytes: number,
  maxTotalBytes: number,
  maxRatio: number,
): Promise<{ archiveType: ArchiveType; files: ExtractedFile[] }> {
  const ext = extname(archivePath).toLowerCase();

  if (ext === ".json" || ext === ".html" || ext === ".htm" || ext === ".md" || ext === ".markdown" || ext === ".txt") {
    const archiveType: ArchiveType = ext === ".json"
      ? "json"
      : (ext === ".html" || ext === ".htm")
        ? "html"
        : (ext === ".md" || ext === ".markdown")
          ? "md"
          : "txt";
    const size = statSync(archivePath).size;
    if (size > maxEntryBytes) {
      quarantine.record(basename(archivePath), "entry_too_large", `file ${size} > ${maxEntryBytes} bytes`);
      return { archiveType, files: [] };
    }
    return { archiveType, files: [{ name: basename(archivePath), text: readFileSync(archivePath, "utf8") }] };
  }

  if (ext === ".zip") {
    const files = await extractTextFilesFromZip(archivePath, quarantine, maxEntryBytes, maxTotalBytes, maxRatio);
    return { archiveType: "zip", files };
  }

  if (ext === ".rar") {
    const files = await extractTextFilesFromRar(archivePath, quarantine, maxEntryBytes, maxTotalBytes, maxRatio);
    return { archiveType: "rar", files };
  }

  throw new Error(`Unsupported archive extension: ${ext} (expected .zip, .rar, .json, .html, .md, or .txt)`);
}

function parseJsonByProvider(
  data: unknown,
  provider: ResolvedProvider,
  projectSlug: string | null,
): NormalizedMessage[] {
  switch (provider) {
    case "chatgpt": return parseChatGptExport(data, projectSlug);
    case "claude": return parseClaudeExport(data, projectSlug);
    case "gemini": return parseGeminiExport(data, projectSlug);
    case "grok": return parseGrokExport(data, projectSlug);
    case "deepseek": return parseDeepSeekExport(data, projectSlug);
    case "perplexity": return parsePerplexityExport(data, projectSlug);
    default: return [];
  }
}

function defaultPlatformForProvider(provider: ResolvedProvider): SourcePlatform {
  if (provider === "chatgpt") return "chatgpt";
  if (provider === "claude") return "claude";
  if (provider === "gemini") return "gemini";
  return "local";
}

function inferCortexHome(ledger: PartitionedLedger, override?: string): string {
  if (override) return override;
  if (process.env.ASTRAL_CORTEX_HOME) return process.env.ASTRAL_CORTEX_HOME;
  try {
    return dirname(dirname(ledger.partitionPath("self")));
  } catch {
    return join(tmpdir(), "astral-cortex");
  }
}

export async function ingestOfficialExport(
  archivePath: string,
  providerInput: ExportProvider,
  ledger: PartitionedLedger,
  options?: IngestExportOptions,
): Promise<IngestReport> {
  const cortexHome = inferCortexHome(ledger, options?.cortexHome);
  const maxEntryBytes = options?.maxEntryBytes ?? MAX_ENTRY_BYTES;
  const maxTotalBytes = options?.maxTotalBytes ?? MAX_TOTAL_ARCHIVE_BYTES;
  const maxRatio = options?.maxRatio ?? MAX_DECOMPRESSION_RATIO;
  const projectSlug = normalizeSlug(options?.project_slug ?? null);
  const quarantine = createQuarantineSink(archivePath, cortexHome);

  const { archiveType, files } = await extractTextFilesFromArchive(
    archivePath,
    quarantine,
    maxEntryBytes,
    maxTotalBytes,
    maxRatio,
  );

  const normalized: NormalizedMessage[] = [];
  let resolvedProvider: ResolvedProvider | null = providerInput === "auto" ? null : providerInput;

  for (const file of files) {
    const ext = extname(file.name).toLowerCase();

    if (ext === ".html" || ext === ".htm") {
      if (providerInput !== "auto" && providerInput !== "takeout-html" && providerInput !== "gemini") continue;
      const msgs = parseTakeoutHtmlExport(file.text, file.name, projectSlug);
      if (msgs.length > 0 && !resolvedProvider) resolvedProvider = msgs[0]!.provider;
      normalized.push(...msgs);
      continue;
    }

    if (ext === ".md" || ext === ".markdown" || ext === ".txt") {
      if (providerInput !== "auto" && providerInput !== "markdown") continue;
      const msgs = parseMarkdownExport(file.text, file.name, projectSlug);
      if (msgs.length > 0 && !resolvedProvider) resolvedProvider = "markdown";
      normalized.push(...msgs);
      continue;
    }

    if (ext === ".json") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(file.text.replace(/^\uFEFF/, ""));
      } catch (err) {
        quarantine.record(file.name, "invalid_json", err instanceof Error ? err.message : String(err));
        continue;
      }
      const fileProvider: ResolvedProvider | null = providerInput === "auto"
        ? detectJsonProvider(parsed, file.name)
        : providerInput;
      if (!fileProvider) {
        quarantine.record(file.name, "unrecognized_format", "unable to auto-detect JSON export provider");
        continue;
      }
      if (!resolvedProvider) resolvedProvider = fileProvider;
      normalized.push(...parseJsonByProvider(parsed, fileProvider, projectSlug));
    }
  }

  const finalProvider: ResolvedProvider = resolvedProvider ?? (providerInput === "auto" ? "markdown" : providerInput);
  const reportPlatform: SourcePlatform = normalized[0]?.source_platform ?? defaultPlatformForProvider(finalProvider);

  const ingested: Engram[] = [];
  const byRole: Record<AuthorRole, number> = { self: 0, ai: 0, other: 0 };
  let totalSecretsScrubbed = 0;
  let skippedDuplicates = 0;

  const commitBatch = () => {
    // Fallback ledger key scan only when no SQLite index is supplied
    const ledgerKeyMap = options?.index ? null : new Map<string, string>();
    if (ledgerKeyMap) {
      for (const existing of ledger.readAll()) {
        if (existing.idempotency_key) ledgerKeyMap.set(existing.idempotency_key, existing.engram_id);
      }
    }
    const batchKeys = new Map<string, string>();
    const lastByConv = new Map<string, string>();
    const occByConv = new Map<string, Map<string, number>>();

    for (const msg of normalized) {
      const convKey = msg.source_conversation_id ?? msg.title;
      const safeConvId = sanitizeIdPart(withoutSecrets(msg.source_conversation_id ?? msg.title), "default");
      const contentHash16 = sha256Hex16(`${msg.author_role}\n${msg.content.trim()}`);

      // Prepend-proof turn slot: prefer stable source_message_id, else per-conversation (role, contentHash) occurrence index
      let turnSlot: string;
      if (msg.source_message_id && msg.source_message_id.trim()) {
        turnSlot = sanitizeIdPart(withoutSecrets(msg.source_message_id), "msg");
      } else {
        let occMap = occByConv.get(convKey);
        if (!occMap) {
          occMap = new Map<string, number>();
          occByConv.set(convKey, occMap);
        }
        const occKey = `${msg.author_role}:${contentHash16}`;
        const occ = occMap.get(occKey) ?? 0;
        occMap.set(occKey, occ + 1);
        turnSlot = `occ${occ}`;
      }
      const idempKey = `archive:${msg.provider}:${safeConvId}:${turnSlot}:${contentHash16}`;

      const existingId =
        batchKeys.get(idempKey)
        ?? (options?.index ? options.index.hasIdempotencyKey(idempKey) : ledgerKeyMap?.get(idempKey))
        ?? null;
      if (existingId) {
        skippedDuplicates++;
        lastByConv.set(convKey, existingId);
        continue;
      }

      // Scrub secrets strictly BEFORE hitting disk and clamp title to schema limit (1..512 chars)
      const titleScrub = scrubSecrets(msg.title);
      const safeTitle = titleScrub.scrubbed.replace(/\s+/g, " ").trim().slice(0, 512) || "Untitled Export";
      const bodyScrub = scrubSecrets(msg.content);
      const combinedTypes = [...new Set([...titleScrub.summary.types, ...bodyScrub.summary.types])].sort();
      const count = titleScrub.summary.secrets_scrubbed + bodyScrub.summary.secrets_scrubbed;
      totalSecretsScrubbed += count;

      const synapses: Synapse[] = [];
      const prevInConv = lastByConv.get(convKey);
      if (prevInConv) {
        synapses.push({
          target_id: prevInConv,
          relation: msg.author_role === "self" ? "authored" : "provenance",
          weight: 1.0,
        });
      }

      const tags = normalizeTags([
        "layer:archive-import",
        sourceTag(msg.provider),
        // Before they are put in small letters, which hides the shape of a key.
        ...withoutSecrets(msg.tags),
      ]);

      const engram = ledger.append({
        author_role: msg.author_role,
        shelf: "saved",
        source_platform: msg.source_platform,
        source_app: msg.source_app,
        source_conversation_id: withoutSecrets(msg.source_conversation_id),
        idempotency_key: idempKey,
        title: safeTitle,
        content: bodyScrub.scrubbed,
        created_at: msg.created_at,
        project_slug: normalizeSlug(withoutSecrets(msg.project_slug)),
        tags,
        synapses,
        redaction_summary: {
          secrets_scrubbed: count,
          types: combinedTypes,
        },
      });

      batchKeys.set(idempKey, engram.engram_id);
      lastByConv.set(convKey, engram.engram_id);
      byRole[engram.author_role]++;
      ingested.push(engram);
      if (options?.onEngram) {
        options.onEngram(engram);
      } else if (options?.index) {
        options.index.indexEngram(engram);
      }
    }
  };

  ledger.withWriteLock(() => {
    if (options?.index) {
      options.index.withTransaction(commitBatch);
    } else {
      commitBatch();
    }
  });

  return {
    platform: reportPlatform,
    provider: finalProvider,
    archive_type: archiveType,
    ingested,
    skipped_duplicates: skippedDuplicates,
    quarantined: quarantine.count,
    quarantine_reasons: quarantine.reasons,
    secrets_scrubbed: totalSecretsScrubbed,
    by_role: byRole,
  };
}
