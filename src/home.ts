import { countWords } from "./ledger/store.js";
import { withoutKeys } from "./ingest/scrubber.js";
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { defaultDbPath, ensureCortexDirs, resolveCortexConfig, sameFolder, writeSavedHome } from "./config.js";
import { CortexIndex } from "./index/sqlite.js";
import { sha256Hex } from "./ledger/crypto.js";
import { PARTITION_FILES, PartitionedLedger, type ChainVerificationResult } from "./ledger/store.js";
import type { Engram } from "./types.js";

/** Left in a folder whose records were moved away, so a process that still has it open stops writing there. */
export const MOVED_MARKER = "MOVED.json";

export function assertNotMoved(homeDir: string): void {
  const marker = join(homeDir, MOVED_MARKER);
  if (!existsSync(marker)) return;
  throw new Error(`Cortex has moved out of ${homeDir}. Restart this program so it opens the new folder.`);
}

export function isInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Records are private and must never end up in a Git repository. */
export function assertOutsideGit(dir: string): void {
  for (let at = resolve(dir); ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) throw new Error(`${resolve(dir)} is inside the Git repository ${at}. Choose a folder outside Git.`);
    if (dirname(at) === at) return;
  }
}

export function isEmptyOrMissing(dir: string): boolean {
  return !existsSync(dir) || (lstatSync(dir).isDirectory() && readdirSync(dir).length === 0);
}

export function listFiles(root: string, skip: (rel: string) => boolean = () => false): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (skip(child)) continue;
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile()) out.push(child);
    }
  };
  if (existsSync(root)) walk("");
  return out.sort();
}

/** The index is rebuilt rather than copied, and the marker belongs to the folder it is in. */
export function isNotRecordFile(rel: string): boolean {
  return rel === "index" || rel === MOVED_MARKER || /\.sqlite(-wal|-shm)?$/i.test(rel);
}

export function assertChainsValid(results: ChainVerificationResult[], where: string): void {
  const bad = results.filter((r) => !r.valid);
  if (bad.length === 0) return;
  throw new Error(`The records in ${where} do not verify, so nothing was changed. Partition(s): ${bad.map((b) => `${b.author_role} (${b.errors.length} problem(s))`).join(", ")}`);
}

function assertSettingIsUsed(): void {
  if (process.env.ASTRAL_CORTEX_HOME) {
    throw new Error("ASTRAL_CORTEX_HOME is set and wins over the saved folder. Clear it first, then run this again.");
  }
}

/** Opens the index that belongs to a records folder and refills it from the ledger. */
export function rebuildIndexFor(homeDir: string, keyRef: string | null, dbPath: string, state?: Parameters<CortexIndex["rebuild"]>[1]): number {
  const engrams = new PartitionedLedger(join(homeDir, "ledger"), keyRef).readAll();
  const index = new CortexIndex(dbPath);
  try {
    index.rebuild(engrams, state);
    const total = index.getCounts().total;
    if (total !== engrams.length) throw new Error(`The rebuilt index holds ${total} of ${engrams.length} records`);
    return total;
  } finally {
    index.close();
  }
}

export interface MoveReport {
  from: string;
  to: string;
  files: number;
  partitions: ChainVerificationResult[];
  caught_up: CatchUpReport;
  old_folder_kept: true;
}

/** Copies the records to an empty folder, proves the copy, and only then switches to it. The old folder stays. */
export function moveHome(target: string): MoveReport {
  assertSettingIsUsed();
  const cfg = resolveCortexConfig();
  const from = cfg.homeDir;
  const to = resolve(target);
  assertNotMoved(from);
  if (isInside(from, to) || isInside(to, from)) throw new Error("The new folder cannot be the current one, inside it, or around it.");
  if (!isEmptyOrMissing(to)) throw new Error(`${to} is not empty. Choose a new or empty folder.`);
  assertOutsideGit(to);
  ensureCortexDirs(cfg);

  const source = new PartitionedLedger(cfg.ledgerDir, cfg.keyRef);
  assertChainsValid(source.verifyAll(), from);

  const staging = `${to}.incoming-${process.pid}`;
  if (existsSync(staging)) throw new Error(`${staging} already exists. Remove it and run this again.`);
  let partitions: ChainVerificationResult[];
  let files: string[];
  try {
    mkdirSync(staging, { recursive: true });
    files = listFiles(from, isNotRecordFile);
    for (const rel of files) {
      // Another program may still be adding records: take a whole snapshot of each file and prove that snapshot.
      const bytes = readFileSync(join(from, rel));
      const dest = join(staging, rel);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, bytes, { flag: "wx" });
      if (sha256Hex(readFileSync(dest)) !== sha256Hex(bytes)) throw new Error(`Copy check failed for ${rel}`);
    }
    partitions = new PartitionedLedger(join(staging, "ledger"), cfg.keyRef).verifyAll();
    assertChainsValid(partitions, "the new copy");
    mkdirSync(join(staging, "proofs"), { recursive: true });

    const current = new CortexIndex(cfg.dbPath);
    let state;
    try {
      state = current.exportState();
    } finally {
      current.close();
    }
    rebuildIndexFor(staging, cfg.keyRef, process.env.ASTRAL_CORTEX_DB ? cfg.dbPath : defaultDbPath(to), state);
    if (existsSync(to)) rmdirSync(to);
    renameSync(staging, to);
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    throw err;
  }

  writeSavedHome(to);
  writeFileSync(join(from, MOVED_MARKER), JSON.stringify({ moved_to: to, moved_at: new Date().toISOString() }, null, 2) + "\n", "utf8");
  return { from, to, files: files.length, partitions, caught_up: catchUp(from), old_folder_kept: true };
}

export interface UseReport {
  home: string;
  records: number;
  previous: string | null;
  previous_records: number;
}

/** Points Cortex at a folder without moving anything: an existing Cortex folder, or an empty one. */
export function useHome(target: string): UseReport {
  assertSettingIsUsed();
  const to = resolve(target);
  assertOutsideGit(to);
  if (!isEmptyOrMissing(to) && !existsSync(join(to, "ledger"))) {
    throw new Error(`${to} has files in it but no Cortex records. Choose an empty folder or an existing Cortex folder.`);
  }

  // The current folder may be gone, which is a good reason to be here.
  let previous: string | null = null;
  let previousRecords = 0;
  let switches: Record<string, string> = {};
  let keyRef = process.env.ASTRAL_CORTEX_KEY_REF ?? null;
  try {
    const cfg = resolveCortexConfig();
    keyRef = cfg.keyRef;
    previous = cfg.homeDir;
    previousRecords = existsSync(cfg.ledgerDir) ? new PartitionedLedger(cfg.ledgerDir, keyRef).readAll().length : 0;
    if (existsSync(cfg.dbPath)) {
      const index = new CortexIndex(cfg.dbPath);
      if (index.getReadingOff()) switches = { ...switches, reading_off: "true" };
      if (index.getWritingOff()) switches = { ...switches, writing_off: "true" };
      index.close();
    }
  } catch {
    // Unreadable setting or folder: the new choice replaces it.
  }

  mkdirSync(join(to, "ledger"), { recursive: true });
  mkdirSync(join(to, "proofs"), { recursive: true });
  const ledger = new PartitionedLedger(join(to, "ledger"), keyRef);
  assertChainsValid(ledger.verifyAll(), to);
  const dbPath = process.env.ASTRAL_CORTEX_DB ? resolve(process.env.ASTRAL_CORTEX_DB) : defaultDbPath(to);
  const records = rebuildIndexFor(to, keyRef, dbPath);
  const index = new CortexIndex(dbPath);
  // A switch that is on stays on in the new folder.
  for (const [k, v] of Object.entries(switches)) index.setSetting(k, v);
  index.close();

  if (existsSync(join(to, MOVED_MARKER))) unlinkSync(join(to, MOVED_MARKER));
  writeSavedHome(to);
  return { home: to, records, previous: previous && !sameFolder(previous, to) ? previous : null, previous_records: previousRecords };
}

export interface CatchUpReport {
  from: string;
  carried: number;
  redacted: number;
  needs_review: string[];
}

/** A record as it may be carried: the key rule, which the program that wrote it may not have had. */
function cleaned(e: Engram): Engram {
  const out = withoutKeys({ ...e, content: e.content ?? "" });
  return {
    ...out,
    content: e.content === null ? null : out.content,
    word_count: e.content === null ? e.word_count : countWords(out.content),
    redaction_summary: out.redaction_summary.secrets_scrubbed ? out.redaction_summary : e.redaction_summary,
  };
}

/** The same record, whatever was taken out of its text since. */
const sameHead = (a: Engram, b: Engram) => a.author_role === b.author_role && a.created_at === b.created_at && a.title === b.title;

const looseKey = (e: Engram) => JSON.stringify([e.author_role, e.created_at, e.title, e.word_count]);
const exactKey = (e: Engram) => JSON.stringify([looseKey(e), e.content]);

/**
 * Brings over records that a still-running older program wrote to a former folder after a move.
 * Safe to repeat. Carried records join the current hash chain, so they get new ids.
 */
export function catchUp(oldHome: string): CatchUpReport {
  const cfg = resolveCortexConfig();
  const from = resolve(oldHome);
  if (sameFolder(from, cfg.homeDir)) throw new Error("That is the folder Cortex already uses.");
  if (!existsSync(join(from, "ledger"))) throw new Error(`There are no Cortex records in ${from}.`);
  assertNotMoved(cfg.homeDir);
  ensureCortexDirs(cfg);
  const source = new PartitionedLedger(join(from, "ledger"), cfg.keyRef);
  assertChainsValid(source.verifyAll(), from);
  const target = new PartitionedLedger(cfg.ledgerDir, cfg.keyRef);
  const index = new CortexIndex(cfg.dbPath);
  const report: CatchUpReport = { from, carried: 0, redacted: 0, needs_review: [] };
  try {
    const present = target.readAll();
    const byId = new Map(present.map((e) => [e.engram_id, e]));
    const byExact = new Map(present.map((e) => [exactKey(e), e]));
    const byIdempotency = new Map(present.filter((e) => e.idempotency_key).map((e) => [e.idempotency_key as string, e]));
    const newIds = new Map<string, string>();
    const redact = (e: Engram) => {
      target.redact(e.engram_id);
      index.markRedacted(e.engram_id);
      report.redacted++;
    };

    for (const e of source.readAll().sort((a, b) => (a.engram_id < b.engram_id ? -1 : 1))) {
      const same = byId.get(e.engram_id);
      if (same) {
        if (e.redacted && !same.redacted) redact(same);
        continue;
      }
      if (e.redacted) {
        let matches = present.filter((p) => looseKey(p) === looseKey(e));
        // A copy carried without its key has other words to count.
        if (!matches.length) matches = present.filter((p) => sameHead(p, e));
        if (matches.length === 1) {
          if (!matches[0].redacted) redact(matches[0]);
        } else if (matches.length > 1) {
          report.needs_review.push(e.engram_id);
        }
        continue;
      }
      const already = byExact.get(exactKey(e)) ?? (e.idempotency_key ? byIdempotency.get(e.idempotency_key) : undefined);
      if (already) {
        newIds.set(e.engram_id, already.engram_id);
        continue;
      }
      const c = cleaned(e);
      const carried = byExact.get(exactKey(c));
      if (carried) {
        newIds.set(e.engram_id, carried.engram_id);
        continue;
      }
      // A carried copy that was redacted here since must not come back.
      if (present.some((p) => p.redacted && (looseKey(p) === looseKey(e) || sameHead(p, c)))) continue;
      const added = target.append({
        author_role: c.author_role,
        shelf: c.shelf,
        source_platform: c.source_platform,
        source_app: c.source_app,
        source_conversation_id: c.source_conversation_id,
        idempotency_key: c.idempotency_key,
        title: c.title,
        content: c.content as string,
        created_at: c.created_at,
        private: c.private,
        tags: c.tags,
        project_slug: c.project_slug,
        version_of: e.version_of ? (newIds.get(e.version_of) ?? e.version_of) : null,
        synapses: e.synapses.map((s) => ({ ...s, target_id: newIds.get(s.target_id) ?? s.target_id })),
        redaction_summary: c.redaction_summary,
      });
      index.indexEngram(added);
      newIds.set(e.engram_id, added.engram_id);
      report.carried++;
    }
    assertChainsValid(target.verifyAll(), cfg.homeDir);
    return report;
  } finally {
    index.close();
  }
}

/** Refills the current index from the ledger. If the index file is damaged it is set aside, never deleted. */
export function rebuildCurrentIndex(): { records: number; index: string; damaged_index_kept_as: string | null; note: string | null } {
  const cfg = resolveCortexConfig();
  assertNotMoved(cfg.homeDir);
  ensureCortexDirs(cfg);
  assertChainsValid(new PartitionedLedger(cfg.ledgerDir, cfg.keyRef).verifyAll(), cfg.homeDir);
  const lost = "Folios, proposals, the activity log and the reading and writing switches are not in the records. Bring them back with: cortex restore <archive> <empty folder>";
  const existed = existsSync(cfg.dbPath);
  try {
    return { records: rebuildIndexFor(cfg.homeDir, cfg.keyRef, cfg.dbPath), index: cfg.dbPath, damaged_index_kept_as: null, note: existed ? null : lost };
  } catch (err) {
    if (!/not a database|malformed/i.test(err instanceof Error ? err.message : "")) throw err;
  }
  const aside = `${cfg.dbPath}.damaged-${Date.now()}`;
  for (const suffix of ["", "-wal", "-shm"]) {
    if (existsSync(cfg.dbPath + suffix)) renameSync(cfg.dbPath + suffix, aside + suffix);
  }
  const records = rebuildIndexFor(cfg.homeDir, cfg.keyRef, cfg.dbPath);
  // The switches were lost with the file, so fail closed until the owner turns them back on.
  const index = new CortexIndex(cfg.dbPath);
  index.setReadingOff(true);
  index.setWritingOff(true);
  index.close();
  return { records, index: cfg.dbPath, damaged_index_kept_as: aside, note: `${lost}. Reading and writing are switched off until you turn them back on.` };
}

export function ledgerCounts(ledger: PartitionedLedger): Record<string, number> {
  return Object.fromEntries((Object.keys(PARTITION_FILES) as Array<keyof typeof PARTITION_FILES>).map((r) => [r, ledger.readPartition(r).length]));
}
