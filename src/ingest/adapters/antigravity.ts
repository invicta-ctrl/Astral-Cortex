import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { sha256Hex } from "../../ledger/crypto.js";
import {
  accountTag,
  deriveProjectSlug,
  formatToolSummary,
  isNoiseMessage,
  isSystemEventEnvelope,
  stripBase64AndBinary,
  stripXmlEnvelopes,
  toIsoTimestamp,
} from "./shared.js";
import type { AdapterTurn, CursorEntry, ParsedSessionChunk, SessionAdapter } from "./types.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function extractUuidFromPath(filePath: string): string {
  const parts = filePath.replace(/\\/g, "/").split("/");
  const brainIdx = parts.lastIndexOf("brain");
  if (brainIdx >= 0 && parts[brainIdx + 1]) {
    return parts[brainIdx + 1]!;
  }
  for (const seg of parts) {
    if (UUID_RE.test(seg)) return seg;
  }
  return basename(dirname(filePath));
}

function brainDirFromTranscript(filePath: string): string | null {
  const norm = filePath.replace(/\\/g, "/");
  const marker = "/.system_generated/logs/";
  const idx = norm.lastIndexOf(marker);
  if (idx > 0) return filePath.slice(0, idx);
  return null;
}

export class AntigravityAdapter implements SessionAdapter {
  readonly id = "antigravity" as const;
  readonly sourcePlatform = "antigravity" as const;
  readonly sourceApp = "antigravity";

  constructor(private readonly brainRoots?: string[]) {}

  discoverFiles(): string[] {
    const roots = this.brainRoots ?? [
      join(homedir(), ".gemini", "antigravity", "brain"),
      join(homedir(), ".gemini", "antigravity-cli", "brain"),
    ];

    // Deduplicate by conversation UUID across antigravity/brain and antigravity-cli/brain
    const byUuid = new Map<string, { path: string; isFull: boolean; mtimeMs: number }>();

    for (const root of roots) {
      if (!existsSync(root)) continue;
      let entries;
      try {
        entries = readdirSync(root, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const uuid = entry.name.toLowerCase();
        const logsDir = join(root, entry.name, ".system_generated", "logs");
        const fullPath = join(logsDir, "transcript_full.jsonl");
        const compactPath = join(logsDir, "transcript.jsonl");

        const candidate = existsSync(fullPath)
          ? { path: fullPath, isFull: true }
          : existsSync(compactPath)
            ? { path: compactPath, isFull: false }
            : null;
        if (!candidate) continue;

        let mtimeMs = 0;
        try {
          mtimeMs = statSync(candidate.path).mtimeMs;
        } catch {
          continue;
        }

        const prev = byUuid.get(uuid);
        if (
          !prev
          || (candidate.isFull && !prev.isFull)
          || (candidate.isFull === prev.isFull && mtimeMs > prev.mtimeMs)
        ) {
          byUuid.set(uuid, { ...candidate, mtimeMs });
        }
      }
    }

    return [...byUuid.values()].map((v) => v.path);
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
    const sessionId = extractUuidFromPath(filePath);
    let cwd: string | null = null;
    const turns: AdapterTurn[] = [];
    let lastNonEmptyIdx = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i]?.trim()) {
        lastNonEmptyIdx = i;
        break;
      }
    }
    let nextLineIndex = lines.length;
    let hadTruncatedTail = false;

    const accTag = accountTag("agy");
    for (let i = startLine; i < lines.length; i++) {
      const line = lines[i]?.trim();
      if (!line) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        // Mid-write safety: do not advance cursor past a truncated trailing JSONL line.
        if (i === lastNonEmptyIdx) {
          nextLineIndex = i;
          hadTruncatedTail = true;
          break;
        }
        continue;
      }

      if (typeof obj.cwd === "string" && obj.cwd) cwd = obj.cwd;
      else if (Array.isArray(obj.workspacePaths) && typeof obj.workspacePaths[0] === "string") {
        cwd = obj.workspacePaths[0];
      }

      const stepIndex = typeof obj.step_index === "number" ? obj.step_index : i;
      const recType = String(obj.type ?? "").toUpperCase();
      const occurredAt = toIsoTimestamp(obj.created_at ?? obj.timestamp, st.mtimeMs);

      if (recType === "USER_INPUT") {
        const rawContent = typeof obj.content === "string" ? obj.content : "";
        const cleaned = stripXmlEnvelopes(rawContent);
        if (!isNoiseMessage(cleaned)) {
          if (isSystemEventEnvelope(cleaned)) {
            turns.push({
              turn_index: stepIndex,
              author_role: "other",
              content: cleaned,
              occurred_at: occurredAt,
              tags: ["layer:system-event", accTag],
            });
          } else {
            turns.push({
              turn_index: stepIndex,
              author_role: "self",
              content: cleaned,
              occurred_at: occurredAt,
              tags: ["layer:ai-session", accTag],
            });
          }
        }
      } else if (recType === "PLANNER_RESPONSE") {
        // Strictly use content only; skip thinking
        const rawContent = typeof obj.content === "string" ? stripBase64AndBinary(obj.content).trim() : "";
        if (!isNoiseMessage(rawContent)) {
          turns.push({
            turn_index: stepIndex,
            author_role: "ai",
            content: rawContent,
            occurred_at: occurredAt,
            tags: ["layer:ai-session", accTag],
          });
        }
      } else if (
        recType === "TOOL_CALL"
        || recType === "TOOL_RESULT"
        || typeof obj.tool_name === "string"
        || typeof obj.toolName === "string"
      ) {
        const toolName = String(obj.tool_name ?? obj.toolName ?? obj.name ?? recType);
        const detail = typeof obj.target === "string"
          ? obj.target
          : typeof obj.status === "string"
            ? obj.status
            : "";
        turns.push({
          turn_index: stepIndex,
          author_role: "other",
          content: formatToolSummary(toolName, detail),
          occurred_at: occurredAt,
          tags: ["layer:tool", accTag],
        });
      }
      // SYSTEM_MESSAGE, GENERIC raw tool outputs, etc. are skipped to prevent bloat
    }

    // Optionally ingest finished walkthrough.md / task.md artifacts once (stable high turn indices)
    const brainDir = brainDirFromTranscript(filePath);
    if (brainDir) {
      const artifacts = [
        { name: "walkthrough.md", idx: 900_001 },
        { name: "task.md", idx: 900_002 },
      ];
      for (const art of artifacts) {
        const artPath = join(brainDir, art.name);
        if (!existsSync(artPath)) continue;
        try {
          const artStat = statSync(artPath);
          const artText = stripBase64AndBinary(readFileSync(artPath, "utf8")).trim();
          if (!isNoiseMessage(artText)) {
            turns.push({
              turn_index: art.idx,
              author_role: "ai",
              content: `[Artifact: ${art.name}]\n${artText.slice(0, 8000)}`,
              occurred_at: new Date(artStat.mtimeMs).toISOString(),
              tags: ["layer:artifact", accTag],
            });
          }
        } catch {
          // ignore unreadable artifact
        }
      }
    }

    const nextCursor: CursorEntry = {
      path: filePath,
      mtimeMs: hadTruncatedTail ? 0 : st.mtimeMs,
      size: hadTruncatedTail ? Math.max(0, st.size - 1) : st.size,
      lastLineOrIndex: nextLineIndex,
      sessionId,
      contentHash: sha256Hex(`${st.size}:${nextLineIndex}:${turns.length}`),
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
