import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { assertDbOutsideVault, ensureCortexDirs, resolveCortexConfig } from "./config.js";
import { CortexIndex } from "./index/sqlite.js";
import { sha256Hex } from "./ledger/crypto.js";
import { PartitionedLedger } from "./ledger/store.js";
import type { CortexConfig, Engram } from "./types.js";

export interface SnapshotResult {
  snapshot_path: string;
  date: string;
  bytes: number;
  sha256: string;
  engrams_count: number;
  created_at: string;
}

export interface RebuildResult {
  db_path: string;
  engrams_rebuilt: number;
  ledger_sources: string[];
  canonical_hash: string;
}

function formatDateYmd(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * Atomic SQLite snapshot using VACUUM INTO -> gzip -> atomic temp-file-then-rename.
 * Writes `cortex-YYYY-MM-DD.sqlite.gz` to `<outDir>` (default `<vaultDir>/_astral/snapshots` or `<homeDir>/snapshots`).
 */
export function createSqliteSnapshot(
  cfg: CortexConfig,
  options?: { outDir?: string; date?: Date },
): SnapshotResult {
  assertDbOutsideVault(cfg.dbPath, cfg.vaultDir);
  if (!existsSync(cfg.dbPath)) {
    throw new Error(`Cannot snapshot: SQLite database does not exist at ${cfg.dbPath}`);
  }

  const outDir = resolve(
    options?.outDir
      ?? (cfg.vaultDir ? join(cfg.vaultDir, "_astral", "snapshots") : join(cfg.homeDir, "snapshots")),
  );
  mkdirSync(outDir, { recursive: true });

  const now = options?.date ?? new Date();
  const ymd = formatDateYmd(now);
  const finalPath = join(outDir, `cortex-${ymd}.sqlite.gz`);
  const tmpSqlite = join(outDir, `.cortex-${ymd}.${process.pid}.${Date.now()}.tmp.sqlite`);
  const tmpGz = `${finalPath}.${process.pid}.${Date.now()}.tmp`;

  let engramsCount = 0;
  const db = new DatabaseSync(cfg.dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const row = db.prepare("SELECT COUNT(*) AS c FROM engrams").get() as { c?: number } | undefined;
    engramsCount = Number(row?.c ?? 0);
    const escaped = tmpSqlite.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escaped}';`);
  } finally {
    db.close();
  }

  try {
    const rawBytes = readFileSync(tmpSqlite);
    const gzBytes = gzipSync(rawBytes, { level: 9 });
    writeFileSync(tmpGz, gzBytes);
    renameSync(tmpGz, finalPath);
    return {
      snapshot_path: finalPath,
      date: ymd,
      bytes: gzBytes.length,
      sha256: sha256Hex(gzBytes),
      engrams_count: engramsCount,
      created_at: now.toISOString(),
    };
  } finally {
    rmSync(tmpSqlite, { force: true });
    rmSync(tmpGz, { force: true });
  }
}

/** Decompress a `.sqlite.gz` snapshot to a target SQLite path (for verification/restore). */
export function extractSqliteSnapshot(snapshotGzPath: string, destDbPath: string): void {
  const gz = readFileSync(snapshotGzPath);
  const raw = gunzipSync(gz);
  const tmp = `${destDbPath}.${process.pid}.tmp`;
  writeFileSync(tmp, raw);
  renameSync(tmp, destDbPath);
}

function readNdjsonEngramsFromDir(dir: string): Engram[] {
  if (!existsSync(dir)) return [];
  const out: Engram[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.endsWith(".ndjson")) continue;
    const raw = readFileSync(join(dir, entry.name), "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as Engram;
        if (parsed && typeof parsed.engram_id === "string") out.push(parsed);
      } catch {
        // Ignore malformed lines during deterministic rebuild; quarantine handles bad records.
      }
    }
  }
  return out;
}

/**
 * Deterministic full rebuild of `cortex.sqlite` from `<homeDir>/ledger` and optional `<vaultDir>/_astral/ledger/{human,ai}`.
 * Produces an identical index regardless of prior SQLite state.
 */
export function rebuildCortexDatabase(overrides?: Partial<CortexConfig>): RebuildResult {
  const cfg = resolveCortexConfig(overrides);
  assertDbOutsideVault(cfg.dbPath, cfg.vaultDir);
  ensureCortexDirs(cfg);

  const sources: string[] = [];
  const byId = new Map<string, Engram>();

  if (existsSync(cfg.ledgerDir)) {
    const ledger = new PartitionedLedger(cfg.ledgerDir, cfg.keyRef);
    for (const eng of ledger.readAll()) {
      byId.set(eng.engram_id, eng);
    }
    sources.push(cfg.ledgerDir);
  }

  if (cfg.vaultDir) {
    for (const sub of ["human", "ai"]) {
      const dir = join(cfg.vaultDir, "_astral", "ledger", sub);
      if (existsSync(dir)) {
        for (const eng of readNdjsonEngramsFromDir(dir)) {
          if (!byId.has(eng.engram_id)) byId.set(eng.engram_id, eng);
        }
        sources.push(dir);
      }
    }
  }

  const ordered = [...byId.values()].sort((a, b) => a.engram_id.localeCompare(b.engram_id));

  // Remove old DB files so rebuild is 100% deterministic from scratch
  for (const suffix of ["", "-wal", "-shm"]) {
    if (existsSync(cfg.dbPath + suffix)) rmSync(cfg.dbPath + suffix, { force: true });
  }

  const index = new CortexIndex(cfg.dbPath);
  try {
    index.rebuild(ordered);
    const total = index.getCounts().total;
    if (total !== ordered.length) {
      throw new Error(`Rebuild count mismatch: indexed ${total} of ${ordered.length} engrams`);
    }
    const canonical = ordered.map((e) => `${e.engram_id}:${e.crypto.envelope_hash}`).join("\n");
    return {
      db_path: cfg.dbPath,
      engrams_rebuilt: total,
      ledger_sources: sources,
      canonical_hash: sha256Hex(canonical),
    };
  } finally {
    index.close();
  }
}
