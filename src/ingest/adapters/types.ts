import type { AuthorRole, SourcePlatform } from "../../types.js";

export interface CursorEntry {
  path: string;
  mtimeMs: number;
  size: number;
  lastLineOrIndex: number;
  sessionId: string;
  contentHash: string;
}

export interface AdapterTurn {
  turn_index: number;
  author_role: AuthorRole;
  content: string;
  occurred_at: string;
  tags?: string[];
}

export interface ParsedSessionChunk {
  session_id: string;
  parent_session_id?: string | null;
  source_platform: SourcePlatform;
  source_app: string;
  project_slug: string | null;
  turns: AdapterTurn[];
  nextCursor: CursorEntry;
}

export interface SessionAdapter {
  readonly id: "claude-code" | "gemini-cli" | "antigravity";
  readonly sourcePlatform: SourcePlatform;
  readonly sourceApp: string;
  discoverFiles(): string[];
  parseIncremental(filePath: string, cursor?: CursorEntry): ParsedSessionChunk | null;
}
