import { resolveSpaceAndSubproject, type CanonicalSpace } from "../brain-meta/spaces.js";
import type { CortexEngine } from "../engine.js";
import { isSystemEventEnvelope } from "./adapters/shared.js";
import type { AuthorRole } from "../types.js";

const APP_DISPLAY_NAMES = new Map<string, string>([
  ["claude-code", "Claude Code"],
  ["claude", "Claude"],
  ["antigravity", "Antigravity"],
  ["gemini-cli", "Gemini CLI"],
  ["gemini", "Gemini"],
  ["astral-router", "Astral Router"],
  ["chatgpt", "ChatGPT"],
  ["grok", "Grok"],
  ["deepseek", "DeepSeek"],
  ["perplexity", "Perplexity"],
  ["memoria", "Memoria"],
  ["local", "Local"],
  ["manual", "Manual"],
  ["router", "Astral Router"],
]);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

const TRIVIAL_TURN_RE =
  /^(?:hi+|hello+|hey+|yo+|sup|continue|yes|yep|yeah|no|nope|ok|okay|ack|push|commit|ship\s+it|thanks?|thank\s+you|ty|thx|proceed|go\s+ahead|do\s+it|sounds\s+good|lgtm|approved?|done|nice|great|cool|ping|pong|retry|next|status|pls|please|sure|got\s+it)[.!?\s]*$/i;

const RAW_SESSION_TITLE_RE =
  /^[a-z0-9._-]+\s+session\s+[a-z0-9:._-]+\s*#\d+$/i;
const UUID_ONLY_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_HASH_ONLY_RE = /^(?:sess_|eng_)?[0-9a-f]{12,}$/i;

const UUID_INLINE_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const HEX_HASH_INLINE_RE = /\b[0-9a-f]{12,}\b/gi;
const XML_STRIP_BLOCKS_RE =
  /<(pasted_content|system-reminder|task-notification|agent-message|cross-session-message|relay|context|ADDITIONAL_METADATA|SYSTEM_MESSAGE)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi;
const XML_STRIP_UNCLOSED_RE =
  /<(?:pasted_content|system-reminder|task-notification|agent-message|cross-session-message|relay|context|ADDITIONAL_METADATA|SYSTEM_MESSAGE)(?:\s[^>]*)?>[\s\S]*$/gi;
const SYSTEM_NOTIFICATION_LINE_RE = /\[SYSTEM NOTIFICATION(?:\b[^\]]*\]|\s*[:\-]|$)[^\r\n]*/gi;
const XML_USER_REQ_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i;
const XML_ANY_TAG_RE = /<\/?[a-zA-Z_][a-zA-Z0-9_:-]*(?:\s[^>]*)?>/g;
const AT_QUOTED_PATH_RE = /@["'][^"']+["']/g;
const WIN_PATH_RE = /\b[a-zA-Z]:[\\/][^\s"'<>|]+/g;
const UNIX_PATH_RE = /(?:^|\s)\/(?:[a-zA-Z0-9._-]+\/){2,}[a-zA-Z0-9._-]*/g;
const MISSION_PREFIX_RE = /^(?:#{1,4}\s*)?(?:additional\s+orchestrator\s+mission|master\s+orchestrator\s+mission|orchestrator\s+mission|mission|task|objective)\s*:\s*/i;

const MAX_TITLE_LEN = 60;

/** Formats a source app identifier into a clean Title-Case display name. */
export function formatCleanAppName(sourceApp: string | null | undefined): string {
  const raw = (sourceApp ?? "").trim();
  if (!raw) return "Session";
  const mapped = APP_DISPLAY_NAMES.get(raw.toLowerCase());
  if (mapped) return mapped;
  return raw
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((p) => {
      if (p.toLowerCase() === "cli") return "CLI";
      if (p.toLowerCase() === "ai") return "AI";
      if (p.toLowerCase() === "mcp") return "MCP";
      return p.charAt(0).toUpperCase() + p.slice(1).toLowerCase();
    })
    .join(" ");
}

function formatMonthDay(isoOrMs: string | number | undefined): string {
  const ms = typeof isoOrMs === "number" ? isoOrMs : isoOrMs ? Date.parse(isoOrMs) : Date.now();
  const d = Number.isNaN(ms) ? new Date() : new Date(ms);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

export function isRawSessionOrHashTitle(title: string | null | undefined): boolean {
  if (!title) return true;
  const t = title.trim();
  if (!t) return true;
  return RAW_SESSION_TITLE_RE.test(t) || UUID_ONLY_RE.test(t) || HEX_HASH_ONLY_RE.test(t);
}

function normalizeAllCaps(text: string): string {
  const letters = text.replace(/[^a-zA-Z]/g, "");
  if (letters.length < 4) return text;
  const upperRatio = text.replace(/[^A-Z]/g, "").length / letters.length;
  if (upperRatio < 0.78) return text;
  // Normalize ALL-CAPS headings/slugs to clean Title/Sentence case
  return text
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/\b([a-z])/g, (m) => m.toUpperCase())
    .replace(/\b(Ai|Api|Cli|Mcp|Ipc|Ui|Sql|Sqlite|Fts|Wal|Onnx|Json|Html|Css)\b/g, (m) => {
      const low = m.toLowerCase();
      if (low === "sqlite") return "SQLite";
      return m.toUpperCase();
    });
}

function clampAtWordBoundary(text: string, maxLen = MAX_TITLE_LEN): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  const sliced = clean.slice(0, maxLen - 1);
  const lastSpace = sliced.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(maxLen * 0.55) ? sliced.slice(0, lastSpace) : sliced;
  return `${cut.replace(/[\s,;:—–-]+$/, "")}…`;
}

/**
 * Deterministically extracts a clean human-readable title candidate (<=60 chars) from a turn body.
 * Returns `null` for trivial turns or system-event envelopes.
 */
export function extractTurnTitleCandidate(content: string | null | undefined): string | null {
  if (!content) return null;
  let text = content;

  // Prefer inner <USER_REQUEST> if present
  const userReq = XML_USER_REQ_RE.exec(text);
  if (userReq?.[1]) {
    text = userReq[1];
  }

  // Drop closed AND unclosed XML envelope blocks + [SYSTEM NOTIFICATION...] lines before checking trivial
  text = text.replace(XML_STRIP_BLOCKS_RE, " ");
  text = text.replace(XML_STRIP_UNCLOSED_RE, " ");
  text = text.replace(SYSTEM_NOTIFICATION_LINE_RE, " ");
  text = text.replace(/<\/?USER_REQUEST>/gi, " ");
  text = text.replace(XML_ANY_TAG_RE, " ");

  if (!text.trim() || isSystemEventEnvelope(content) && text.trim().length < 8) {
    return null;
  }

  // Strip @quoted paths and Windows/Unix absolute paths
  text = text.replace(AT_QUOTED_PATH_RE, " ");
  text = text.replace(WIN_PATH_RE, " ");
  text = text.replace(UNIX_PATH_RE, " ");

  // Strip inline UUIDs & long hex hashes
  text = text.replace(UUID_INLINE_RE, " ");
  text = text.replace(HEX_HASH_INLINE_RE, " ");

  // Split lines, skipping empty/decorative lines
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^[-=_*`]{3,}$/.test(l));

  if (lines.length === 0) return null;

  // Prefer first substantive Markdown heading
  let picked: string | null = null;
  for (const line of lines) {
    if (/^#{1,4}\s+/.test(line)) {
      const heading = line.replace(/^#{1,4}\s+/, "").replace(MISSION_PREFIX_RE, "").trim();
      const cleanHeading = heading.replace(/[*_`]+/g, "").replace(/\s+/g, " ").trim();
      if (cleanHeading.length >= 4 && !TRIVIAL_TURN_RE.test(cleanHeading) && !isRawSessionOrHashTitle(cleanHeading)) {
        picked = cleanHeading;
        break;
      }
    }
  }

  // Otherwise take first substantive clause/sentence
  if (!picked) {
    for (const line of lines) {
      let clean = line
        .replace(/^[-*•]\s+/, "")
        .replace(/^\d+[.)]\s+/, "")
        .replace(MISSION_PREFIX_RE, "")
        .replace(/[*_`]+/g, "")
        .replace(/\s+/g, " ")
        .trim();
      if (!clean || TRIVIAL_TURN_RE.test(clean)) continue;
      // Split to first sentence / clause boundary if long
      const firstSentence = clean.split(/(?<=[.!?])\s+|\s+[—–]\s+/)[0]?.trim() ?? clean;
      if (firstSentence.length >= 4 && !TRIVIAL_TURN_RE.test(firstSentence)) {
        picked = firstSentence;
        break;
      }
    }
  }

  if (!picked) return null;
  picked = picked.replace(/^[\s:;,\-–—]+|[\s:;,\-–—.]+$/g, "").replace(/\s+/g, " ").trim();
  if (picked.length < 3 || TRIVIAL_TURN_RE.test(picked) || isRawSessionOrHashTitle(picked)) {
    return null;
  }

  picked = normalizeAllCaps(picked);
  return clampAtWordBoundary(picked, MAX_TITLE_LEN);
}

/**
 * Derives one clean session title from the first substantive `author_role === "self"` turn.
 * Falls back to `<Clean App Name> · <Mon DD>`.
 */
export function deriveSessionTitle(
  turns: ReadonlyArray<{ author_role: AuthorRole; content: string; occurred_at?: string; tags?: readonly string[] }>,
  sourceApp: string,
  occurredAt?: string,
): string {
  for (const turn of turns) {
    if (turn.author_role !== "self") continue;
    if (turn.tags?.some((t) => t.toLowerCase() === "layer:system-event")) continue;
    const cand = extractTurnTitleCandidate(turn.content);
    if (cand) return cand;
  }
  const fallbackDate = occurredAt ?? turns[0]?.occurred_at;
  return `${formatCleanAppName(sourceApp)} · ${formatMonthDay(fallbackDate)}`;
}

/** Returns a clean display title (<=60 chars) for an existing Engram row. */
export function deriveDisplayTitleForEngram(
  engram: {
    title: string;
    content: string | null;
    source_app?: string | null;
    source_platform?: string | null;
    source_conversation_id?: string | null;
    created_at: string;
  },
  sessionTitleMap?: ReadonlyMap<string, string>,
): string {
  const rawTitle = (engram.title ?? "").trim();
  if (!isRawSessionOrHashTitle(rawTitle)) {
    const cleaned = extractTurnTitleCandidate(rawTitle) ?? clampAtWordBoundary(normalizeAllCaps(rawTitle), MAX_TITLE_LEN);
    if (cleaned && !isRawSessionOrHashTitle(cleaned)) return cleaned;
  }
  if (engram.source_conversation_id && sessionTitleMap?.has(engram.source_conversation_id)) {
    return sessionTitleMap.get(engram.source_conversation_id)!;
  }
  const fromContent = extractTurnTitleCandidate(engram.content);
  if (fromContent) return fromContent;
  return `${formatCleanAppName(engram.source_app ?? engram.source_platform)} · ${formatMonthDay(engram.created_at)}`;
}

export interface BackfillTitlesReport {
  mode: "dry-run" | "apply";
  total: number;
  would_update_title: number;
  would_update_space: number;
  by_space: Record<CanonicalSpace, number>;
  samples: Array<{
    engram_id: string;
    before_title: string;
    after_title: string;
    space_name: CanonicalSpace;
    subproject: string | null;
  }>;
}

/**
 * Hash-chain-safe backfill of `display_title`, `space_name`, and `subproject` strictly in SQLite.
 * Zero mutations to any `engrams_*.ndjson` file.
 */
export function backfillTitlesAndSpaces(
  engine: CortexEngine,
  options?: { apply?: boolean },
): BackfillTitlesReport {
  const apply = options?.apply === true;
  const rows = engine.index.listAllEngramsForTitleBackfill();

  // Group by source_conversation_id to derive one clean session title per conversation
  const bySession = new Map<string, typeof rows>();
  for (const row of rows) {
    if (!row.source_conversation_id) continue;
    let list = bySession.get(row.source_conversation_id);
    if (!list) {
      list = [];
      bySession.set(row.source_conversation_id, list);
    }
    list.push(row);
  }

  const sessionTitleMap = new Map<string, string>();
  for (const [sid, turns] of bySession) {
    const ordered = [...turns].sort((a, b) => {
      const dt = Date.parse(a.created_at) - Date.parse(b.created_at);
      return dt !== 0 ? dt : a.engram_id.localeCompare(b.engram_id);
    });
    const app = ordered[0]?.source_app ?? ordered[0]?.source_platform ?? "local";
    const title = deriveSessionTitle(
      ordered.map((t) => ({
        author_role: t.author_role,
        content: t.content ?? "",
        occurred_at: t.created_at,
        tags: t.tags,
      })),
      app,
      ordered[0]?.created_at,
    );
    sessionTitleMap.set(sid, title);
  }

  const bySpace: Record<CanonicalSpace, number> = {
    "Astral Ecosystem": 0,
    "Kawing & Co.": 0,
    "Logistics Hub": 0,
    "AI Drama Studio": 0,
    "Civil Engineering": 0,
    "Personal Life": 0,
    "Leadership & Organizations": 0,
    "Research & Innovation": 0,
    "Finance": 0,
    "Unsorted": 0,
  };

  let wouldUpdateTitle = 0;
  let wouldUpdateSpace = 0;
  const samples: BackfillTitlesReport["samples"] = [];
  const updates: Array<{ engram_id: string; display_title: string; space_name: string; subproject: string | null }> = [];

  for (const row of rows) {
    const displayTitle = deriveDisplayTitleForEngram(row, sessionTitleMap);
    const { space_name, subproject } = resolveSpaceAndSubproject({
      project_slug: row.project_slug,
      title: displayTitle,
      content: row.content,
      tags: row.tags,
      shelf: row.shelf,
    });
    bySpace[space_name]++;

    const titleChanged = row.display_title !== displayTitle;
    const spaceChanged = row.space_name !== space_name || row.subproject !== subproject;
    if (titleChanged) wouldUpdateTitle++;
    if (spaceChanged) wouldUpdateSpace++;

    if ((titleChanged || spaceChanged) && samples.length < 20) {
      samples.push({
        engram_id: row.engram_id,
        before_title: row.title,
        after_title: displayTitle,
        space_name,
        subproject,
      });
    }
    if (apply && (titleChanged || spaceChanged)) {
      updates.push({ engram_id: row.engram_id, display_title: displayTitle, space_name, subproject });
    }
  }

  if (apply && updates.length > 0) {
    engine.index.batchUpdateDisplayMeta(updates);
  }

  return {
    mode: apply ? "apply" : "dry-run",
    total: rows.length,
    would_update_title: wouldUpdateTitle,
    would_update_space: wouldUpdateSpace,
    by_space: bySpace,
    samples,
  };
}
