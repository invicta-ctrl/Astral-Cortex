import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import type { ArtifactType, CortexEngine } from "../../engine.js";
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
  artifacts_indexed?: number;
  errors: string[];
}

function readImageDimensions(filePath: string): { width: number; height: number } | null {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.alloc(64);
    const bytes = readSync(fd, buf, 0, 64, 0);
    if (bytes < 24) return null;
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
    if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP" && buf.toString("ascii", 12, 16) === "VP8X" && bytes >= 30) {
      const w = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
      const h = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
      return { width: w, height: h };
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) try { closeSync(fd); } catch { /* ignore */ }
  }
}

function classifyArtifactExt(ext: string): ArtifactType {
  const e = ext.toLowerCase();
  if ([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"].includes(e)) return "image";
  if ([".geojson", ".kml", ".gpx"].includes(e)) return "map";
  if ([".md", ".txt", ".pdf", ".docx", ".pptx", ".xlsx"].includes(e)) return "doc";
  if ([".json", ".yaml", ".yml", ".toml", ".sql"].includes(e)) return "spec";
  if ([".ts", ".tsx", ".js", ".mjs", ".py", ".rs", ".go", ".ps1"].includes(e)) return "code";
  return "other";
}

/** Lightweight zero-LLM sweep over ai-sessions/artifacts/ registering <1 KB pointer cards. */
export function sweepArtifactsDir(engine: CortexEngine, artifactsDir: string, store: CursorStore, dryRun = false): number {
  if (!existsSync(artifactsDir)) return 0;
  let count = 0;
  const walk = (dir: string, depth: number): void => {
    if (depth > 3) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) { walk(full, depth + 1); continue; }
      if (!ent.isFile()) continue;
      let st;
      try { st = statSync(full); } catch { continue; }
      const prev = store.cursors[full];
      if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) continue;
      const ext = extname(ent.name);
      const artifactType = classifyArtifactExt(ext);
      const rel = full.slice(artifactsDir.length).replace(/^[\\/]+/, "").replace(/\\/g, "/");
      const firstSeg = rel.includes("/") ? rel.split("/")[0]! : "general";
      const projectSlug = firstSeg.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "general";
      const hash = createHash("sha256");
      let summary = `${basename(full)} (${st.size} bytes)`;
      const meta: Record<string, unknown> = { bytes: st.size, ext: ext.toLowerCase() };

      if (st.size <= 4 * 1024 * 1024) {
        const raw = readFileSync(full);
        hash.update(raw);
        if (artifactType === "doc" || artifactType === "spec" || artifactType === "code") {
          const text = raw.toString("utf8").slice(0, 8192);
          const headings = text
            .split(/\r?\n/)
            .filter((l) => /^#{1,3}\s+/.test(l))
            .slice(0, 5)
            .map((l) => l.replace(/^#+\s+/, "").trim());
          if (headings.length) {
            summary = `${headings[0]} — ${headings.slice(1).join("; ") || basename(full)}`.slice(0, 260);
            meta.headings = headings;
          }
        } else if (artifactType === "image") {
          const dims = readImageDimensions(full);
          if (dims) {
            summary = `${basename(full)} (${dims.width}x${dims.height}, ${st.size} bytes)`;
            meta.width = dims.width;
            meta.height = dims.height;
          }
        }
      } else {
        hash.update(`${full}:${st.size}:${st.mtimeMs}`);
      }
      const digest = hash.digest("hex");
      if (!dryRun) {
        engine.registerArtifact({
          project_slug: projectSlug,
          artifact_type: artifactType,
          location: `ai-sessions/artifacts/${rel}`,
          summary,
          sha256: digest,
          meta,
          source_app: "cortex-ingest-watch",
        });
      }
      store.cursors[full] = {
        path: full,
        mtimeMs: st.mtimeMs,
        size: st.size,
        lastLineOrIndex: 1,
        sessionId: `artifact:${projectSlug}`,
        contentHash: digest.slice(0, 16),
      };
      count++;
    }
  };
  walk(artifactsDir, 0);
  return count;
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

    const artifactsDir = join(dirname(stateDir), "artifacts");
    const artifactsIndexed = sweepArtifactsDir(engine, artifactsDir, store, dryRun);
    report.artifacts_indexed = artifactsIndexed;

    if (!dryRun) {
      writeCursors(cursorPath, store);
      appendWatchLog(
        stateDir,
        `OK source=${source} scanned=${report.files_scanned} unchanged=${report.files_unchanged} parsed=${report.files_parsed} ingested=${report.turns_ingested} dupes=${report.skipped_duplicates} artifacts=${artifactsIndexed}`,
      );
    }
  } finally {
    if (!dryRun) releaseLock(lockPath);
  }

  return report;
}
