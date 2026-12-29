import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { CortexEngine } from "../../engine.js";
import { AntigravityAdapter } from "./antigravity.js";
import { ClaudeCodeAdapter } from "./claude-code.js";
import { GeminiCliAdapter } from "./gemini-cli.js";
import { resolveAstralSibling } from "./shared.js";
import type { CursorEntry, SessionAdapter } from "./types.js";

export { AntigravityAdapter } from "./antigravity.js";
export { ClaudeCodeAdapter } from "./claude-code.js";
export { GeminiCliAdapter } from "./gemini-cli.js";
export * from "./shared.js";
export * from "./types.js";

export type WatchSourceFilter = "claude" | "gemini" | "antigravity" | "all";

export interface CursorStore {
  version: 1;
  cursors: Record<string, CursorEntry>;
}

export interface WatchOptions {
  source?: WatchSourceFilter;
  dryRun?: boolean;
  stateDir?: string;
  adapters?: SessionAdapter[];
}

export interface WatchReport {
  source: WatchSourceFilter;
  dry_run: boolean;
  lock_busy?: boolean;
  files_scanned: number;
  files_unchanged: number;
  files_parsed: number;
  turns_ingested: number;
  skipped_duplicates: number;
  secrets_scrubbed: number;
  errors: string[];
}

const MAX_LOG_BYTES = 512 * 1024;
const LOCK_STALE_MS = 10 * 60 * 1000;

export function defaultAiSessionsDir(): string {
  return resolve(process.env.ASTRAL_AI_SESSIONS_DIR ?? resolveAstralSibling("ai-sessions"));
}

export function defaultStateDir(): string {
  return join(defaultAiSessionsDir(), "state");
}

export function createAdapters(source: WatchSourceFilter = "all", stateDir?: string): SessionAdapter[] {
  const all: SessionAdapter[] = [
    new ClaudeCodeAdapter(undefined, stateDir),
    new GeminiCliAdapter(undefined, stateDir),
    new AntigravityAdapter(),
  ];
  if (source === "all") return all;
  if (source === "claude") return [all[0]!];
  if (source === "gemini") return [all[1]!];
  return [all[2]!];
}

export function readCursors(cursorPath: string): CursorStore {
  if (!existsSync(cursorPath)) return { version: 1, cursors: {} };
  try {
    const parsed = JSON.parse(readFileSync(cursorPath, "utf8")) as CursorStore;
    if (parsed && typeof parsed === "object" && parsed.cursors && typeof parsed.cursors === "object") {
      return { version: 1, cursors: parsed.cursors };
    }
  } catch {
    // ignore corrupt cursor file, rebuild cleanly
  }
  return { version: 1, cursors: {} };
}

export function writeCursors(cursorPath: string, store: CursorStore): void {
  mkdirSync(dirname(cursorPath), { recursive: true });
  const tmp = `${cursorPath}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n", "utf8");
  renameSync(tmp, cursorPath);
}

export function appendWatchLog(stateDir: string, message: string): void {
  try {
    mkdirSync(stateDir, { recursive: true });
    const logPath = join(stateDir, "ingest-watch.log");
    if (existsSync(logPath) && statSync(logPath).size > MAX_LOG_BYTES) {
      const rotated = join(stateDir, "ingest-watch.log.1");
      rmSync(rotated, { force: true });
      renameSync(logPath, rotated);
    }
    appendFileSync(logPath, `${new Date().toISOString()} ${message}\n`, "utf8");
  } catch {
    // never crash on logging
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function acquireLock(lockPath: string): boolean {
  mkdirSync(dirname(lockPath), { recursive: true });
  if (existsSync(lockPath)) {
    try {
      const st = statSync(lockPath);
      const isTooOld = Date.now() - st.mtimeMs >= LOCK_STALE_MS;
      let alive = false;
      if (!isTooOld) {
        try {
          const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: unknown };
          if (typeof parsed.pid === "number") {
            alive = isPidAlive(parsed.pid);
          }
        } catch {
          alive = false;
        }
      }
      if (alive && !isTooOld) {
        return false;
      }
      rmSync(lockPath, { force: true });
    } catch {
      return false;
    }
  }
  try {
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }), { flag: "wx" });
    return true;
  } catch {
    return false;
  }
}

function releaseLock(lockPath: string): void {
  try {
    rmSync(lockPath, { force: true });
  } catch {
    // ignore
  }
}

export function runIngestWatch(engine: CortexEngine, options: WatchOptions = {}): WatchReport {
  const source = options.source ?? "all";
  const dryRun = Boolean(options.dryRun);
  const stateDir = options.stateDir ?? defaultStateDir();
  const cursorPath = join(stateDir, "ingest-cursors.json");
  const lockPath = join(stateDir, "ingest-watch.lock");

  const report: WatchReport = {
    source,
    dry_run: dryRun,
    files_scanned: 0,
    files_unchanged: 0,
    files_parsed: 0,
    turns_ingested: 0,
    skipped_duplicates: 0,
    secrets_scrubbed: 0,
    errors: [],
  };

  if (!dryRun && !acquireLock(lockPath)) {
    report.lock_busy = true;
    report.errors.push("Another ingest-watch instance is already running.");
    appendWatchLog(stateDir, `BUSY source=${source} lock=${lockPath}`);
    return report;
  }

  try {
    const store = readCursors(cursorPath);
    const adapters = options.adapters ?? createAdapters(source, stateDir);

    for (const adapter of adapters) {
      const files = adapter.discoverFiles();
      for (const filePath of files) {
        report.files_scanned++;
        const prevCursor = store.cursors[filePath];
        try {
          const chunk = adapter.parseIncremental(filePath, prevCursor);
          if (!chunk) {
            report.files_unchanged++;
            continue;
          }
          report.files_parsed++;
          if (!dryRun && chunk.turns.length > 0) {
            const res = engine.ingestSession({
              session_id: chunk.session_id,
              parent_session_id: chunk.parent_session_id,
              source_app: chunk.source_app,
              source_platform: chunk.source_platform,
              project_slug: chunk.project_slug,
              turns: chunk.turns,
            });
            report.turns_ingested += res.ingested_ids.length;
            report.skipped_duplicates += res.skipped_duplicates;
            report.secrets_scrubbed += res.secrets_scrubbed;
          } else if (dryRun) {
            report.turns_ingested += chunk.turns.length;
          }
          store.cursors[filePath] = chunk.nextCursor;
          // Checkpoint incrementally after every parsed file so interrupted backfills keep progress.
          if (!dryRun) {
            writeCursors(cursorPath, store);
          }
        } catch (err) {
          const msg = `${adapter.id} ${filePath}: ${err instanceof Error ? err.message : String(err)}`;
          report.errors.push(msg);
          if (!dryRun) appendWatchLog(stateDir, `ERROR ${msg}`);
        }
      }
    }

    if (!dryRun) {
      writeCursors(cursorPath, store);
      appendWatchLog(
        stateDir,
        `OK source=${source} scanned=${report.files_scanned} unchanged=${report.files_unchanged} parsed=${report.files_parsed} ingested=${report.turns_ingested} dupes=${report.skipped_duplicates}`,
      );
    }
  } finally {
    if (!dryRun) releaseLock(lockPath);
  }

  return report;
}
