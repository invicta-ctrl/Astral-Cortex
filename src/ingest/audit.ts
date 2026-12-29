import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { CortexEngine } from "../engine.js";
import { createAdapters, defaultStateDir, readCursors, type SessionAdapter } from "./adapters/index.js";

export interface AuditOptions {
  stateDir?: string;
  adapters?: SessionAdapter[];
  nowMs?: number;
  staleThresholdMs?: number;
}

export interface AuditReport {
  accuracy_ok: boolean;
  chains_valid: boolean;
  engrams_total: number;
  engrams_kept: number;
  engrams_saved: number;
  files_discovered: number;
  files_tracked: number;
  subagents_tracked: number;
  untracked_files: number;
  stale_cursors: number;
  parse_errors_24h: number;
  by_source: Record<string, number>;
  by_account: Record<string, number>;
  issues: string[];
}

const RAW_SECRET_RE = /\bsk-ant-[A-Za-z0-9_-]{20,}\b|\bsk-proj-[A-Za-z0-9_-]{20,}\b|\bghp_[A-Za-z0-9]{20,}\b|\bAIza[0-9A-Za-z_-]{35}\b|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const SUBAGENT_PATH_RE = /[\\/]subagents[\\/]agent-/i;
const DEFAULT_STALE_MS = 20 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function countRecentLogErrors(logPath: string, nowMs: number): number {
  if (!existsSync(logPath)) return 0;
  try {
    const lines = readFileSync(logPath, "utf8").split(/\r?\n/);
    let count = 0;
    for (const line of lines) {
      if (!line.includes(" ERROR ")) continue;
      const tsStr = line.slice(0, 24);
      const ms = Date.parse(tsStr);
      if (!Number.isNaN(ms) && nowMs - ms <= DAY_MS) {
        count++;
      }
    }
    return count;
  } catch {
    return 0;
  }
}

function spotCheckSecrets(engine: CortexEngine, samplePerPartition = 200): number {
  let leaks = 0;
  for (const role of ["self", "ai", "other"] as const) {
    const filePath = engine.ledger.partitionPath(role);
    if (!existsSync(filePath)) continue;
    try {
      const lines = readFileSync(filePath, "utf8").split(/\r?\n/).filter((l) => l.trim().length > 0);
      const tail = lines.slice(-samplePerPartition);
      for (const line of tail) {
        if (RAW_SECRET_RE.test(line)) leaks++;
      }
    } catch {
      // ignore unreadable
    }
  }
  return leaks;
}

export function runAudit(engine: CortexEngine, options: AuditOptions = {}): AuditReport {
  const nowMs = options.nowMs ?? Date.now();
  const staleThresholdMs = options.staleThresholdMs ?? DEFAULT_STALE_MS;
  const stateDir = options.stateDir ?? defaultStateDir();
  const cursorPath = join(stateDir, "ingest-cursors.json");
  const logPath = join(stateDir, "ingest-watch.log");
  const issues: string[] = [];

  // 1. Hash-chain verification + ledger-vs-SQLite parity (snapshot under write lock to prevent torn reads)
  const { chains, idx } = engine.ledger.withWriteLock(() => ({
    chains: engine.verifyChains(),
    idx: engine.index.getAuditIndexSummary(),
  }));
  const chainsValid = chains.every((c) => c.valid);
  if (!chainsValid) {
    const bad = chains.filter((c) => !c.valid).map((c) => `${c.author_role}(${c.errors.length})`);
    issues.push(`Hash chain verification failed: ${bad.join(", ")}`);
  }

  const ledgerTotal = chains.reduce((acc, c) => acc + c.count, 0);
  if (ledgerTotal !== idx.engrams_total) {
    issues.push(`Ledger/SQLite parity mismatch: ledger=${ledgerTotal}, sqlite=${idx.engrams_total}`);
  }

  // 2. Coverage & freshness accuracy (spans all configured profile roots)
  const adapters = options.adapters ?? createAdapters("all", stateDir);
  const store = readCursors(cursorPath);
  const discovered = new Set<string>();
  for (const adapter of adapters) {
    for (const f of adapter.discoverFiles()) discovered.add(f);
  }

  let filesTracked = 0;
  let subagentsTracked = 0;
  let untrackedFiles = 0;
  let staleCursors = 0;

  for (const filePath of discovered) {
    const cursor = store.cursors[filePath];
    const isSub = SUBAGENT_PATH_RE.test(filePath);
    if (!cursor) {
      untrackedFiles++;
      continue;
    }
    filesTracked++;
    if (isSub) subagentsTracked++;
    try {
      const st = statSync(filePath);
      const lags = st.mtimeMs > cursor.mtimeMs || st.size !== cursor.size;
      const ageMs = nowMs - st.mtimeMs;
      // Flag files modified > 20 min ago whose cursor still lags behind
      if (lags && ageMs > staleThresholdMs) {
        staleCursors++;
      }
    } catch {
      // ignore disappeared file
    }
  }

  if (untrackedFiles > 0) {
    issues.push(`${untrackedFiles} discovered transcript file(s) have no ingest cursor yet`);
  }
  if (staleCursors > 0) {
    issues.push(`${staleCursors} cursor(s) lag behind files last modified > ${Math.round(staleThresholdMs / 60000)}m ago`);
  }

  const parseErrors24h = countRecentLogErrors(logPath, nowMs);
  if (parseErrors24h > 0) {
    issues.push(`${parseErrors24h} ingest error(s) logged in the last 24h`);
  }

  // 3. Secret-leak & shelf-separation spot check
  const secretLeaks = spotCheckSecrets(engine);
  if (secretLeaks > 0) {
    issues.push(`Detected ${secretLeaks} raw secret pattern match(es) in recent ledger records`);
  }
  if (idx.kept_leaks > 0) {
    issues.push(`Detected ${idx.kept_leaks} auto-ingested session/tool/subagent record(s) leaked onto shelf='kept'`);
  }

  const accuracyOk = chainsValid && issues.length === 0;

  return {
    accuracy_ok: accuracyOk,
    chains_valid: chainsValid,
    engrams_total: idx.engrams_total,
    engrams_kept: idx.engrams_kept,
    engrams_saved: idx.engrams_saved,
    files_discovered: discovered.size,
    files_tracked: filesTracked,
    subagents_tracked: subagentsTracked,
    untracked_files: untrackedFiles,
    stale_cursors: staleCursors,
    parse_errors_24h: parseErrors24h,
    by_source: idx.by_source,
    by_account: idx.by_account,
    issues,
  };
}
