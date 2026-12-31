import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { sha256Hex } from "../../ledger/crypto.js";
import {
  accountTag,
  deriveProjectSlug,
  formatToolSummary,
  isNoiseMessage,
  isSystemEventEnvelope,
  resolveAccountRoots,
  shortSessionTag,
  stripBase64AndBinary,
  toIsoTimestamp,
} from "./shared.js";
import type { AdapterTurn, CursorEntry, ParsedSessionChunk, SessionAdapter } from "./types.js";

const SKIP_RECORD_TYPES = new Set([
  "tools-used",
  "api-request-route",
  "queue-operation",
  "progress",
  "system",
  "file-history-snapshot",
  "summary",
  "relocated",
  "attachment",
]);

const SUBAGENT_PATH_RE = /[\\/]subagents[\\/]agent-([^\\/]+)\.jsonl$/i;

function walkJsonl(dir: string, out: string[], depth = 0): void {
  if (depth > 4 || !existsSync(dir)) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkJsonl(full, out, depth + 1);
    } else if (entry.isFile() && extname(entry.name).toLowerCase() === ".jsonl") {
      out.push(full);
    }
  }
}

function summarizeToolInput(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const rec = input as Record<string, unknown>;
  for (const key of ["file_path", "path", "command", "pattern", "url", "query", "description", "task"]) {
    const v = rec[key];
    if (typeof v === "string" && v.trim()) {
      return v.replace(/\s+/g, " ").trim().slice(0, 140);
    }
  }
  return "";
}

export class ClaudeCodeAdapter implements SessionAdapter {
  readonly id = "claude-code" as const;
  readonly sourcePlatform = "claude" as const;
  readonly sourceApp = "claude-code";
  private readonly fileSlots = new Map<string, string>();

  constructor(private readonly baseDirs?: string | string[], private readonly stateDir?: string) {}

  private resolveRoots() {
    return resolveAccountRoots({
      kind: "claude",
      explicit: this.baseDirs,
      envListKey: "CLAUDE_CONFIG_DIRS",
      envSingleKey: "CLAUDE_CONFIG_DIR",
      defaultDir: join(homedir(), ".claude"),
      stateDir: this.stateDir,
    });
  }

  private slotForFile(filePath: string): string {
    const cached = this.fileSlots.get(filePath);
    if (cached) return cached;
    const norm = resolve(filePath).toLowerCase();
    for (const r of this.resolveRoots()) {
      const rootKey = resolve(r.dir).toLowerCase();
      if (norm === rootKey || norm.startsWith(rootKey + sep)) return r.slot;
    }
    return "claude-1";
  }

  discoverFiles(): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const { slot, dir } of this.resolveRoots()) {
      const projectsDir = join(dir, "projects");
      // Never walk an entire profile home if projects/ is absent; allow direct dir only for explicit constructor overrides.
      const scanRoot = existsSync(projectsDir)
        ? projectsDir
        : this.baseDirs !== undefined
          ? dir
          : null;
      if (!scanRoot) continue;
      const found: string[] = [];
      walkJsonl(scanRoot, found);
      for (const f of found) {
        if (seen.has(f)) continue;
        seen.add(f);
        this.fileSlots.set(f, slot);
        out.push(f);
      }
    }
    // Ingest parent sessions before subagents so subagent turns can link back to parent Engrams.
    out.sort((a, b) => Number(SUBAGENT_PATH_RE.test(a)) - Number(SUBAGENT_PATH_RE.test(b)) || a.localeCompare(b));
    return out;
  }

  parseIncremental(filePath: string, cursor?: CursorEntry): ParsedSessionChunk | null {
    if (!existsSync(filePath)) return null;
    const st = statSync(filePath);
    if (cursor && cursor.mtimeMs === st.mtimeMs && cursor.size === st.size) {
      return null;
    }

    const raw = readFileSync(filePath, "utf8");
    const lines = raw.split(/\r?\n/);
    const startLine = cursor && cursor.size >= 0 && st.size >= cursor.size ? cursor.lastLineOrIndex : 0;

    // Find index of the final non-empty line to guard against mid-write truncated trailing JSONL lines.
    let lastNonEmptyIdx = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i]?.trim()) {
        lastNonEmptyIdx = i;
        break;
      }
    }

    const subPathMatch = SUBAGENT_PATH_RE.exec(filePath);
    let isSubagent = Boolean(subPathMatch);
    let agentId: string | null = subPathMatch?.[1] ?? null;
    let parentSessionId: string | null = isSubagent ? basename(dirname(dirname(filePath))) : null;
    let sessionId = cursor?.sessionId || basename(filePath, ".jsonl");
    let cwd: string | null = null;
    const turns: AdapterTurn[] = [];
    let turnCounter = startLine;
    let nextLineIndex = lines.length;
    let hadTruncatedTail = false;

    // Scan header lines for cwd/sessionId/agentId if starting mid-file
    if (startLine > 0) {
      for (let i = 0; i < Math.min(startLine, 20); i++) {
        const line = lines[i]?.trim();
        if (!line) continue;
        try {
          const obj = JSON.parse(line) as Record<string, unknown>;
          if (typeof obj.sessionId === "string" && obj.sessionId) {
            if (isSubagent) parentSessionId = obj.sessionId;
            else sessionId = obj.sessionId;
          }
          if (typeof obj.agentId === "string" && obj.agentId) agentId = obj.agentId;
          if (obj.isSidechain === true) isSubagent = true;
          if (typeof obj.cwd === "string" && obj.cwd) cwd = obj.cwd;
          else if (typeof obj.relocatedCwd === "string" && obj.relocatedCwd) cwd = obj.relocatedCwd;
        } catch {
          // ignore
        }
      }
    }

    const accTag = accountTag(this.slotForFile(filePath));
    for (let i = startLine; i < lines.length; i++) {
      const line = lines[i]?.trim();
      if (!line) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        // Mid-write safety: if the final non-empty line is truncated, do not advance cursor past it.
        if (i === lastNonEmptyIdx) {
          nextLineIndex = i;
          hadTruncatedTail = true;
          break;
        }
        continue;
      }

      if (obj.isSidechain === true) isSubagent = true;
      if (typeof obj.agentId === "string" && obj.agentId) agentId = obj.agentId;
      if (typeof obj.sessionId === "string" && obj.sessionId) {
        if (isSubagent) parentSessionId = obj.sessionId;
        else sessionId = obj.sessionId;
      }
      if (typeof obj.cwd === "string" && obj.cwd) cwd = obj.cwd;
      else if (typeof obj.relocatedCwd === "string" && obj.relocatedCwd) cwd = obj.relocatedCwd;

      const recType = typeof obj.type === "string" ? obj.type : "";
      if (SKIP_RECORD_TYPES.has(recType)) continue;
      if (obj.isMeta === true) continue;

      const message = (obj.message && typeof obj.message === "object")
        ? (obj.message as Record<string, unknown>)
        : null;
      const role = typeof message?.role === "string" ? message.role : recType;
      const occurredAt = toIsoTimestamp(obj.timestamp ?? message?.timestamp, st.mtimeMs);
      const content = message?.content ?? obj.content;

      const subParent = parentSessionId || sessionId;
      const subTags = isSubagent
        ? ["layer:subagent", `parent:${shortSessionTag(subParent).replace(/^session:/, "")}`]
        : [];

      if (role === "user") {
        const textParts: string[] = [];
        if (typeof content === "string") {
          textParts.push(stripBase64AndBinary(content));
        } else if (Array.isArray(content)) {
          for (const block of content) {
            if (!block || typeof block !== "object") continue;
            const b = block as Record<string, unknown>;
            if (b.type === "text" && typeof b.text === "string") {
              textParts.push(stripBase64AndBinary(b.text));
            } else if (b.type === "tool_result" && b.is_error === true) {
              const errText = typeof b.content === "string" ? b.content.slice(0, 120) : "error";
              turns.push({
                turn_index: turnCounter++,
                author_role: "other",
                content: formatToolSummary(String(b.tool_use_id ?? "tool_result"), `error: ${errText}`),
                occurred_at: occurredAt,
                tags: ["layer:tool", accTag, ...subTags],
              });
            }
          }
        }
        const merged = textParts.join("\n").trim();
        if (!isNoiseMessage(merged)) {
          if (isSystemEventEnvelope(merged)) {
            turns.push({
              turn_index: turnCounter++,
              author_role: "other",
              content: merged,
              occurred_at: occurredAt,
              tags: ["layer:system-event", accTag, ...subTags],
            });
          } else {
            // Subagent user prompts are task briefs delegated by the parent AI, never typed by the human.
            turns.push({
              turn_index: turnCounter++,
              author_role: isSubagent ? "ai" : "self",
              content: merged,
              occurred_at: occurredAt,
              tags: isSubagent ? [...subTags, accTag] : ["layer:ai-session", accTag],
            });
          }
        }
      } else if (role === "assistant") {
        const textParts: string[] = [];
        if (typeof content === "string") {
          textParts.push(stripBase64AndBinary(content));
        } else if (Array.isArray(content)) {
          for (const block of content) {
            if (!block || typeof block !== "object") continue;
            const b = block as Record<string, unknown>;
            if (b.type === "thinking" || b.type === "redacted_thinking" || b.type === "image") {
              continue;
            }
            if (b.type === "text" && typeof b.text === "string") {
              textParts.push(stripBase64AndBinary(b.text));
            } else if (b.type === "tool_use" && typeof b.name === "string") {
              const target = summarizeToolInput(b.input);
              turns.push({
                turn_index: turnCounter++,
                author_role: "other",
                content: formatToolSummary(b.name, target),
                occurred_at: occurredAt,
                tags: ["layer:tool", accTag, ...subTags],
              });
            }
          }
        }
        const merged = textParts.join("\n").trim();
        if (!isNoiseMessage(merged)) {
          turns.push({
            turn_index: turnCounter++,
            author_role: "ai",
            content: merged,
            occurred_at: occurredAt,
            tags: isSubagent ? [...subTags, accTag] : ["layer:ai-session", accTag],
          });
        }
      }
    }

    const finalParentId = isSubagent ? (parentSessionId || sessionId) : null;
    const finalSessionId = isSubagent
      ? `${finalParentId}:sub:${agentId || basename(filePath, ".jsonl")}`
      : sessionId;

    const nextCursor: CursorEntry = {
      path: filePath,
      mtimeMs: hadTruncatedTail ? 0 : st.mtimeMs,
      size: hadTruncatedTail ? Math.max(0, st.size - 1) : st.size,
      lastLineOrIndex: nextLineIndex,
      sessionId: finalSessionId,
      contentHash: sha256Hex(`${st.size}:${nextLineIndex}:${turns.length}`),
    };

    return {
      session_id: finalSessionId,
      parent_session_id: finalParentId,
      source_platform: this.sourcePlatform,
      source_app: this.sourceApp,
      project_slug: deriveProjectSlug(cwd),
      turns,
      nextCursor,
    };
  }
}
