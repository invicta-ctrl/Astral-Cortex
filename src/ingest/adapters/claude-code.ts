import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join } from "node:path";
import { sha256Hex } from "../../ledger/crypto.js";
import {
  deriveProjectSlug,
  formatToolSummary,
  isNoiseMessage,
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
]);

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

  constructor(private readonly baseDir?: string) {}

  discoverFiles(): string[] {
    const root = this.baseDir
      ?? (process.env.CLAUDE_CONFIG_DIR
        ? join(process.env.CLAUDE_CONFIG_DIR, "projects")
        : join(homedir(), ".claude", "projects"));
    const out: string[] = [];
    walkJsonl(root, out);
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
    const startLine = cursor && st.size >= cursor.size ? cursor.lastLineOrIndex : 0;

    let sessionId = cursor?.sessionId || basename(filePath, ".jsonl");
    let cwd: string | null = null;
    const turns: AdapterTurn[] = [];
    let turnCounter = startLine;

    // Scan header lines for cwd/sessionId if starting mid-file
    if (startLine > 0) {
      for (let i = 0; i < Math.min(startLine, 20); i++) {
        const line = lines[i]?.trim();
        if (!line) continue;
        try {
          const obj = JSON.parse(line) as Record<string, unknown>;
          if (typeof obj.sessionId === "string" && obj.sessionId) sessionId = obj.sessionId;
          if (typeof obj.cwd === "string" && obj.cwd) cwd = obj.cwd;
          else if (typeof obj.relocatedCwd === "string" && obj.relocatedCwd) cwd = obj.relocatedCwd;
        } catch {
          // ignore
        }
      }
    }

    for (let i = startLine; i < lines.length; i++) {
      const line = lines[i]?.trim();
      if (!line) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }

      if (typeof obj.sessionId === "string" && obj.sessionId) sessionId = obj.sessionId;
      if (typeof obj.cwd === "string" && obj.cwd) cwd = obj.cwd;
      else if (typeof obj.relocatedCwd === "string" && obj.relocatedCwd) cwd = obj.relocatedCwd;

      const recType = typeof obj.type === "string" ? obj.type : "";
      if (SKIP_RECORD_TYPES.has(recType)) continue;
      if (obj.isMeta === true || obj.isSidechain === true) continue;

      const message = (obj.message && typeof obj.message === "object")
        ? (obj.message as Record<string, unknown>)
        : null;
      const role = typeof message?.role === "string" ? message.role : recType;
      const occurredAt = toIsoTimestamp(obj.timestamp ?? message?.timestamp, st.mtimeMs);
      const content = message?.content ?? obj.content;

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
                tags: ["layer:tool"],
              });
            }
          }
        }
        const merged = textParts.join("\n").trim();
        if (!isNoiseMessage(merged)) {
          turns.push({
            turn_index: turnCounter++,
            author_role: "self",
            content: merged,
            occurred_at: occurredAt,
            tags: ["layer:ai-session"],
          });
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
                tags: ["layer:tool"],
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
            tags: ["layer:ai-session"],
          });
        }
      }
    }

    const nextCursor: CursorEntry = {
      path: filePath,
      mtimeMs: st.mtimeMs,
      size: st.size,
      lastLineOrIndex: lines.length,
      sessionId,
      contentHash: sha256Hex(`${st.size}:${lines.length}:${turns.length}`),
    };

    return {
      session_id: sessionId,
      source_platform: this.sourcePlatform,
      source_app: this.sourceApp,
      project_slug: deriveProjectSlug(cwd),
      turns,
      nextCursor,
    };
  }
}
