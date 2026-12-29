import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, resolve, sep } from "node:path";
import { sha256Hex } from "../../ledger/crypto.js";
import {
  accountTag,
  deriveProjectSlug,
  formatToolSummary,
  isNoiseMessage,
  resolveAccountRoots,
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
  private readonly fileSlots = new Map<string, string>();

  constructor(private readonly baseDirs?: string | string[], private readonly stateDir?: string) {}

  private resolveRoots() {
    return resolveAccountRoots({
      kind: "gemini",
      explicit: this.baseDirs,
      envListKey: "GEMINI_CLI_HOMES",
      envSingleKey: "GEMINI_CLI_HOME",
      defaultDir: join(homedir(), ".gemini"),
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
    return "gemini-1";
  }

  discoverFiles(): string[] {
    const seen = new Set<string>();
    const out: string[] = [];

    for (const { slot, dir } of this.resolveRoots()) {
      const dotGeminiTmp = join(dir, ".gemini", "tmp");
      const directTmp = join(dir, "tmp");
      // Never walk an entire profile home if tmp/ is absent; allow direct dir only for explicit constructor overrides.
      const geminiHome = existsSync(dotGeminiTmp)
        ? dotGeminiTmp
        : existsSync(directTmp)
          ? directTmp
          : this.baseDirs !== undefined
            ? dir
            : null;
      if (!geminiHome || !existsSync(geminiHome)) continue;

      let projectDirs;
      try {
        projectDirs = readdirSync(geminiHome, { withFileTypes: true });
      } catch {
        continue;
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
            const full = join(chatsDir, f.name);
            if (seen.has(full)) continue;
            seen.add(full);
            this.fileSlots.set(full, slot);
            out.push(full);
          }
        }
      }
    }
    out.sort((a, b) => a.localeCompare(b));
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

    const accTag = accountTag(this.slotForFile(filePath));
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
            tags: ["layer:ai-session", accTag],
          });
        }
      } else if (rawRole === "gemini" || rawRole === "model" || rawRole === "assistant") {
        if (!isNoiseMessage(text)) {
          turns.push({
            turn_index: turnCounter++,
            author_role: "ai",
            content: text,
            occurred_at: occurredAt,
            tags: ["layer:ai-session", accTag],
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
            tags: ["layer:tool", accTag],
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
