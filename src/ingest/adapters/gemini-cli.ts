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

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return stripBase64AndBinary(content);
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        parts.push(stripBase64AndBinary(item));
      } else if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        if (rec.thought === true || rec.type === "thinking" || rec.inlineData || rec.inline_data) continue;
        if (typeof rec.text === "string") parts.push(stripBase64AndBinary(rec.text));
        else if (typeof rec.content === "string") parts.push(stripBase64AndBinary(rec.content));
      }
    }
    return parts.join("\n").trim();
  }
  if (content && typeof content === "object") {
    const rec = content as Record<string, unknown>;
    if (typeof rec.text === "string") return stripBase64AndBinary(rec.text);
    if (Array.isArray(rec.parts)) return extractTextFromContent(rec.parts);
  }
  return "";
}

export class GeminiCliAdapter implements SessionAdapter {
  readonly id = "gemini-cli" as const;
  readonly sourcePlatform = "gemini" as const;
  readonly sourceApp = "gemini-cli";

  constructor(private readonly baseDir?: string) {}

  discoverFiles(): string[] {
    const geminiHome = this.baseDir
      ?? (process.env.GEMINI_CLI_HOME
        ? join(process.env.GEMINI_CLI_HOME, ".gemini", "tmp")
        : join(homedir(), ".gemini", "tmp"));
    if (!existsSync(geminiHome)) return [];

    const out: string[] = [];
    let projectDirs;
    try {
      projectDirs = readdirSync(geminiHome, { withFileTypes: true });
    } catch {
      return out;
    }

    for (const entry of projectDirs) {
      if (!entry.isDirectory()) continue;
      const chatsDir = join(geminiHome, entry.name, "chats");
      if (!existsSync(chatsDir)) continue;
      let files;
      try {
        files = readdirSync(chatsDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const f of files) {
        if (f.isFile() && extname(f.name).toLowerCase() === ".json") {
          out.push(join(chatsDir, f.name));
        }
      }
    }
    return out;
  }

  parseIncremental(filePath: string, cursor?: CursorEntry): ParsedSessionChunk | null {
    if (!existsSync(filePath)) return null;
    const st = statSync(filePath);
    if (cursor && cursor.mtimeMs === st.mtimeMs && cursor.size === st.size) {
      return null;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(filePath, "utf8"));
    } catch {
      return null;
    }

    const root = (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      ? (parsed as Record<string, unknown>)
      : null;

    const rawMessages: unknown[] = Array.isArray(parsed)
      ? parsed
      : Array.isArray(root?.messages)
        ? (root.messages as unknown[])
        : Array.isArray(root?.history)
          ? (root.history as unknown[])
          : Array.isArray(root?.turns)
            ? (root.turns as unknown[])
            : [];

    const sessionId = (typeof root?.sessionId === "string" && root.sessionId)
      || (typeof root?.session_id === "string" && root.session_id)
      || cursor?.sessionId
      || basename(filePath, ".json");

    const cwd = (typeof root?.cwd === "string" && root.cwd)
      || (typeof root?.workspacePath === "string" && root.workspacePath)
      || (typeof root?.projectPath === "string" && root.projectPath)
      || null;

    const startIndex = cursor && rawMessages.length >= cursor.lastLineOrIndex ? cursor.lastLineOrIndex : 0;
    const turns: AdapterTurn[] = [];
    let turnCounter = startIndex * 2;

    for (let i = startIndex; i < rawMessages.length; i++) {
      const item = rawMessages[i];
      if (!item || typeof item !== "object") continue;
      const msg = item as Record<string, unknown>;
      const rawRole = String(msg.type ?? msg.role ?? "").toLowerCase();
      const occurredAt = toIsoTimestamp(msg.timestamp ?? msg.createdAt ?? root?.lastUpdated ?? root?.startTime, st.mtimeMs);

      if (rawRole === "system" || rawRole === "info" || rawRole === "error" || rawRole === "thought") {
        continue;
      }

      const text = extractTextFromContent(msg.content ?? msg.parts ?? msg.text);
      if (rawRole === "user" || rawRole === "human") {
        if (!isNoiseMessage(text)) {
          turns.push({
            turn_index: turnCounter++,
            author_role: "self",
            content: text,
            occurred_at: occurredAt,
            tags: ["layer:ai-session"],
          });
        }
      } else if (rawRole === "gemini" || rawRole === "model" || rawRole === "assistant") {
        if (!isNoiseMessage(text)) {
          turns.push({
            turn_index: turnCounter++,
            author_role: "ai",
            content: text,
            occurred_at: occurredAt,
            tags: ["layer:ai-session"],
          });
        }
        const toolCalls = Array.isArray(msg.toolCalls) ? msg.toolCalls : [];
        for (const tc of toolCalls) {
          if (!tc || typeof tc !== "object") continue;
          const call = tc as Record<string, unknown>;
          const name = String(call.name ?? call.displayName ?? "tool");
          const status = typeof call.status === "string" ? call.status : "";
          turns.push({
            turn_index: turnCounter++,
            author_role: "other",
            content: formatToolSummary(name, status),
            occurred_at: occurredAt,
            tags: ["layer:tool"],
          });
        }
      }
    }

    const nextCursor: CursorEntry = {
      path: filePath,
      mtimeMs: st.mtimeMs,
      size: st.size,
      lastLineOrIndex: rawMessages.length,
      sessionId,
      contentHash: sha256Hex(`${st.size}:${rawMessages.length}:${turns.length}`),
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
