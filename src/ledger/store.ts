import { withoutSecrets } from "../secrets.js";
import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { AuthorRole, Engram, RedactionSummary, Shelf, SourcePlatform, Synapse } from "../types.js";
import {
  GENESIS_PREV_HASH,
  computeEnvelopeHash,
  computePayloadHash,
  createAtRestCipher,
  generateSalt,
  type AtRestCipher,
} from "./crypto.js";
import { makeEngramId } from "./ulid.js";

export const PARTITION_FILES: Record<AuthorRole, string> = {
  self: "engrams_self.ndjson",
  ai: "engrams_ai.ndjson",
  other: "engrams_other.ndjson",
};

export interface AppendEngramInput {
  author_role: AuthorRole;
  shelf?: Shelf;
  source_platform: SourcePlatform;
  source_app?: string | null;
  source_conversation_id?: string | null;
  idempotency_key?: string | null;
  title: string;
  content: string;
  created_at?: string;
  private?: boolean;
  tags?: string[];
  project_slug?: string | null;
  version_of?: string | null;
  synapses?: Synapse[];
  redaction_summary?: RedactionSummary;
}

export interface ChainVerificationResult {
  author_role: AuthorRole;
  valid: boolean;
  count: number;
  redacted_count: number;
  head_hash: string;
  errors: string[];
}

export function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

/**
 * The record without its text. The title, tags and folder are sealed into envelope_hash, which the next record points at:
 * a key in them is taken out and the cleaned header is sealed beside the old hash, so that the chain still links and
 * verifies.
 */
function redactedOf(old: Engram): Engram {
  const before = { title: old.title, tags: old.tags, project_slug: old.project_slug, source_app: old.source_app, source_conversation_id: old.source_conversation_id };
  const head = withoutSecrets(before);
  const cleaned: Engram = { ...old, ...head, content: null, redacted: true, crypto: { ...old.crypto, salt: null } };
  if (JSON.stringify(head) === JSON.stringify(before)) return cleaned;
  return { ...cleaned, crypto: { ...cleaned.crypto, scrubbed_hash: computeEnvelopeHash(old.crypto.prev_hash, cleaned, old.crypto.payload_hash) } };
}

/** Originals that `clean-keys` replaced, each to the copy that stands for it now. */
export function cleanedInto(records: readonly Engram[]): Map<string, string> {
  const byId = new Map(records.map((r) => [r.engram_id, r]));
  const out = new Map<string, string>();
  for (const record of records) {
    let now = record;
    for (let steps = 0; now.crypto.cleaned_into && steps < records.length; steps++) {
      const next = byId.get(now.crypto.cleaned_into);
      if (next?.version_of !== now.engram_id) break;
      now = next;
    }
    if (now !== record) out.set(record.engram_id, now.engram_id);
  }
  return out;
}

/** A partition as read: its lines, the records in them, and half a line at the end where a write stopped. */
interface Read {
  lines: string[];
  items: Engram[];
  torn: boolean;
}

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export class PartitionedLedger {
  private readonly cipher: AtRestCipher;
  private lockDepth = 0;
  /** Whether a partition was rewritten under the lock now held. */
  private rewrote = false;

  /** With no folder it can only parse and check partition text, for example from an archive. */
  constructor(
    private readonly ledgerDir: string | null,
    keyRef: string | null = null,
    private readonly limits: { lockWaitMs?: number; now?: () => number } = {},
  ) {
    if (this.ledgerDir) mkdirSync(this.ledgerDir, { recursive: true });
    this.cipher = createAtRestCipher(keyRef);
  }

  partitionPath(role: AuthorRole): string {
    if (!this.ledgerDir) throw new Error("This ledger has no folder");
    return join(this.ledgerDir, PARTITION_FILES[role]);
  }

  readPartition(role: AuthorRole): Engram[] {
    return this.read(this.raw(role)).items;
  }

  private raw(role: AuthorRole): string {
    const filePath = this.partitionPath(role);
    return existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
  }

  private parseLine(line: string): Engram {
    return JSON.parse(this.cipher.unprotect(line)) as Engram;
  }

  /**
   * Every record of a partition. Only a last line that was never finished (no line end) and does not parse is skipped:
   * anything else that cannot be read stops the read, as before.
   */
  private read(raw: string): Read {
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const items: Engram[] = [];
    for (let i = 0; i < lines.length; i++) {
      try {
        items.push(this.parseLine(lines[i]!));
      } catch (err) {
        if (i !== lines.length - 1 || raw.endsWith("\n")) throw err;
        return { lines: lines.slice(0, i), items, torn: true };
      }
    }
    return { lines, items, torn: false };
  }

  parsePartition(raw: string): Engram[] {
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    return lines.map((line) => JSON.parse(this.cipher.unprotect(line)) as Engram);
  }

  readAll(): Engram[] {
    return [
      ...this.readPartition("self"),
      ...this.readPartition("ai"),
      ...this.readPartition("other"),
    ];
  }

  getById(engramId: string): Engram | null {
    for (const role of ["self", "ai", "other"] as const) {
      const found = this.readPartition(role).find((e) => e.engram_id === engramId);
      if (found) return found;
    }
    return null;
  }

  /** Re-entrant cross-process write lock guarding ledger + index critical sections. */
  withWriteLock<T>(fn: () => T): T {
    if (!this.ledgerDir) return fn();
    if (this.lockDepth > 0) {
      this.lockDepth++;
      try {
        return fn();
      } finally {
        this.lockDepth--;
      }
    }
    const lockPath = join(this.ledgerDir, ".append.lock");
    const deadline = Date.now() + (this.limits.lockWaitMs ?? 15_000);
    const mine = JSON.stringify({ pid: process.pid, ts: Date.now(), id: randomUUID() });
    let acquired = false;
    while (!acquired) {
      try {
        writeFileSync(lockPath, mine, { flag: "wx" });
        acquired = true;
      } catch (err) {
        // Windows says EPERM, not EEXIST, while the holder's lock file is being deleted.
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "EEXIST" && code !== "EPERM" && code !== "EACCES") throw err;
        const gone = this.breakDeadLock(lockPath);
        if (Date.now() >= deadline) {
          let pid: unknown;
          try { pid = (JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: unknown }).pid; } catch { /* gone or cut off */ }
          throw new Error(`Timed out waiting for ledger lock ${lockPath}, held by ${typeof pid === "number" ? `process ${pid}` : "an unknown process"}. Delete that file only if no Cortex program is running.`);
        }
        if (!gone) pause(15);
      }
    }
    this.lockDepth++;
    this.rewrote = false;
    try {
      return fn();
    } finally {
      this.lockDepth--;
      // Only our own: if another process took it for dead meanwhile, the lock there now is not ours to remove.
      try { if (readFileSync(lockPath, "utf8") === mine) rmSync(lockPath, { force: true }); } catch { /* ignore */ }
      // One rewrite after another would never leave the others, who look every 15 ms, a moment to save.
      if (this.rewrote) pause(40);
    }
  }

  /**
   * Removes a lock whose holder is gone, and says whether to try again at once. A holder that still runs is never robbed,
   * however long it takes: two writers at once would lose a record.
   */
  private breakDeadLock(lockPath: string): boolean {
    let seen: string;
    let written: number;
    try {
      written = statSync(lockPath).mtimeMs;
      seen = readFileSync(lockPath, "utf8");
    } catch {
      return false;
    }
    // Dead only when its process is gone. No clock is asked: one that stepped, or a sleep, would rob a living writer. A
    // number that another program has taken since a crash is for the owner, whom the message tells which file it is.
    let dead = false;
    let pid: unknown;
    try { pid = (JSON.parse(seen) as { pid?: unknown }).pid; } catch { /* still being written, or cut off */ }
    if (typeof pid !== "number" || pid <= 0) {
      dead = (this.limits.now?.() ?? Date.now()) - written > 5_000;
    } else {
      try { process.kill(pid, 0); } catch (e) { dead = (e as NodeJS.ErrnoException)?.code !== "EPERM"; }
    }
    if (!dead) return false;
    // One process at a time looks again and removes it: otherwise the second would remove the lock the first has just taken.
    const guard = `${lockPath}.break`;
    try {
      writeFileSync(guard, String(process.pid), { flag: "wx" });
    } catch {
      try { if (Date.now() - statSync(guard).mtimeMs > 30_000) rmSync(guard, { force: true }); } catch { /* gone */ }
      return false;
    }
    try {
      if (readFileSync(lockPath, "utf8") === seen) rmSync(lockPath, { force: true });
      return true;
    } catch {
      return false;
    } finally {
      try { rmSync(guard, { force: true }); } catch { /* ignore */ }
    }
  }

  /** The last line of a partition, where it starts in bytes, and whether it was finished. */
  private lastLine(path: string): { text: string; start: number; ended: boolean } | null {
    if (!existsSync(path)) return null;
    const size = statSync(path).size;
    for (let chunk = 64 * 1024; size > 0; chunk *= 4) {
      const from = Math.max(0, size - chunk);
      const buf = Buffer.alloc(size - from);
      const fd = openSync(path, "r");
      try {
        readSync(fd, buf, 0, buf.length, from);
      } finally {
        closeSync(fd);
      }
      let end = buf.length;
      while (end > 0 && (buf[end - 1] === 10 || buf[end - 1] === 13)) end--;
      const before = end > 0 ? buf.lastIndexOf(10, end - 1) : -1;
      if (end > 0 && (before >= 0 || from === 0)) return { text: buf.toString("utf8", before + 1, end), start: from + before + 1, ended: end < buf.length };
      if (from === 0) return null;
    }
    return null;
  }

  /**
   * The record the next one is sealed to. A write that stopped halfway leaves half a line: it is moved to a file of its
   * own first, kept and said aloud, so that nothing is glued to it. Under the lock.
   */
  private tailRecord(role: AuthorRole): Engram | null {
    const path = this.partitionPath(role);
    const tail = this.lastLine(path);
    if (!tail) return null;
    let record: Engram;
    try {
      record = this.parseLine(tail.text);
    } catch (err) {
      if (tail.ended) throw err;
      const aside = `${path}.torn-${Date.now()}`;
      writeFileSync(aside, `${tail.text}\n`, { flag: "a" });
      truncateSync(path, tail.start);
      console.error(`Cortex: a torn last line of ${path} was set aside in ${aside}`);
      return this.tailRecord(role);
    }
    if (!tail.ended) appendFileSync(path, "\n", "utf8");
    return record;
  }

  append(input: AppendEngramInput): Engram {
    // Read before the lock: it takes long, and a record that is there stays there.
    if (input.version_of && !this.getById(input.version_of)) {
      throw new Error(`Cannot create version_of nonexistent engram: ${input.version_of}`);
    }
    return this.withWriteLock(() => {
      const prevHash = this.tailRecord(input.author_role)?.crypto.envelope_hash ?? GENESIS_PREV_HASH;
      const engram = this.seal(prevHash, input);
      const encoded = this.cipher.protect(JSON.stringify(engram));
      appendFileSync(this.partitionPath(input.author_role), encoded + "\n", "utf8");
      return engram;
    });
  }

  /** A new record, sealed to the one before it. */
  private seal(prevHash: string, input: AppendEngramInput): Engram {
    const wordCount = countWords(input.content);
    const pastedMixed = input.author_role === "self" && wordCount > 500;
    const engramId = makeEngramId();
    const createdAt = input.created_at ?? new Date().toISOString();
    const salt = generateSalt();
    const payloadHash = computePayloadHash(salt, input.content);

    const headerBase = {
      engram_id: engramId,
      schema_version: "1.1.0" as const,
      created_at: createdAt,
      author_role: input.author_role,
      shelf: (input.shelf ?? "kept") as Shelf,
      source_platform: input.source_platform,
      source_app: input.source_app ?? null,
      source_conversation_id: input.source_conversation_id ?? null,
      idempotency_key: input.idempotency_key ?? null,
      title: input.title,
      private: Boolean(input.private),
      pasted_mixed: pastedMixed,
      word_count: wordCount,
      tags: input.tags ?? [],
      project_slug: input.project_slug ?? null,
      version_of: input.version_of ?? null,
      synapses: input.synapses ?? [],
      ...(input.redaction_summary ? { redaction_summary: input.redaction_summary } : {}),
    };

    const envelopeHash = computeEnvelopeHash(prevHash, headerBase, payloadHash);
    return {
      ...headerBase,
      content: input.content,
      redacted: false,
      crypto: {
        salt,
        payload_hash: payloadHash,
        prev_hash: prevHash,
        envelope_hash: envelopeHash,
        merkle_batch_id: null,
        ots_proof_path: null,
      },
    };
  }

  /**
   * Takes keys out of these records of one partition in a single step: each gets a cleaned copy at the end (`version_of`
   * the old one) and the old one is redacted. A crash leaves all of it done or none of it. One already redacted only has
   * its header cleaned.
   */
  replaceCleaned(role: AuthorRole, ids: ReadonlySet<string>, clean: (old: Engram) => AppendEngramInput): { copies: Engram[]; redacted: Engram[] } {
    return this.change(role, (items) => {
      const copies: Engram[] = [];
      const redacted: Engram[] = [];
      const changed = new Set<number>();
      let prevHash = items.at(-1)?.crypto.envelope_hash ?? GENESIS_PREV_HASH;
      items.forEach((old, i) => {
        if (!ids.has(old.engram_id)) return;
        let next = redactedOf(old);
        if (!old.redacted) {
          const copy = this.seal(prevHash, { ...clean(old), author_role: role, version_of: old.engram_id });
          copies.push(copy);
          prevHash = copy.crypto.envelope_hash;
          next = { ...next, crypto: { ...next.crypto, cleaned_into: copy.engram_id } };
        }
        items[i] = next;
        redacted.push(next);
        changed.add(i);
      });
      for (const copy of copies) changed.add(items.push(copy) - 1);
      return { changed, out: { copies, redacted } };
    });
  }

  /**
   * Changes records of a partition. Reading, cleaning and encrypting are done before the lock, since with a key each line
   * takes long; under it the file must still be what was read. A line that does not change is kept byte for byte.
   * `edit` changes the records it is given, or adds to them, and says which.
   */
  private change<T>(role: AuthorRole, edit: (items: Engram[]) => { changed: ReadonlySet<number>; out: T }): T {
    for (let attempt = 1; attempt <= 5; attempt++) {
      const done = this.tryChange(role, edit);
      if (done) return done.out;
    }
    // Against a program that never stops saving, the last try holds the lock all through.
    return this.withWriteLock(() => this.tryChange(role, edit)!.out);
  }

  private tryChange<T>(role: AuthorRole, edit: (items: Engram[]) => { changed: ReadonlySet<number>; out: T }): { out: T } | null {
    let raw = this.raw(role);
    let read = this.read(raw);
    if (read.torn) {
      this.withWriteLock(() => this.tailRecord(role));
      raw = this.raw(role);
      read = this.read(raw);
    }
    const { lines, items } = read;
    const { changed, out } = edit(items);
    if (!changed.size) return { out };
    const text = items.map((item, i) => (i < lines.length && !changed.has(i) ? lines[i] : this.cipher.protect(JSON.stringify(item)))).join("\n") + "\n";
    return this.withWriteLock(() => {
      if (this.raw(role) !== raw) return null;
      this.swap(role, text);
      return { out };
    });
  }

  /**
   * Replaces a partition as one step, under the write lock: a new copy is written beside it, flushed and renamed over
   * it, so that a crash leaves the old file or the new one and never part of one.
   */
  private swap(role: AuthorRole, text: string): void {
    const path = this.partitionPath(role);
    const fresh = `${path}.tmp`;
    const fd = openSync(fresh, "w");
    try {
      writeFileSync(fd, text, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // Windows refuses the rename for as long as a reader has the file open.
    for (let attempt = 1; ; attempt++) {
      try {
        renameSync(fresh, path);
        this.rewrote = true;
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (attempt >= 200 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) {
          rmSync(fresh, { force: true });
          throw err;
        }
        pause(10);
      }
    }
  }

  /**
   * Local cryptographic redaction: wipes content and salt while preserving payload_hash and envelope_hash,
   * keeping the entire partition hash chain 100% verifiable without exposing redacted bytes.
   */
  redact(engramId: string): Engram {
    for (const role of ["self", "ai", "other"] as const) {
      const updated = this.change(role, (items) => {
        const i = items.findIndex((e) => e.engram_id === engramId);
        if (i < 0) return { changed: new Set<number>(), out: null };
        items[i] = redactedOf(items[i]!);
        return { changed: new Set([i]), out: items[i]! };
      });
      if (updated) return updated;
    }
    throw new Error(`Engram not found for redaction: ${engramId}`);
  }

  attachProof(engramIds: string[], batchId: string, otsProofPath: string): number {
    const idSet = new Set(engramIds);
    let updatedCount = 0;
    for (const role of ["self", "ai", "other"] as const) {
      updatedCount += this.change(role, (items) => {
        const changed = new Set<number>();
        items.forEach((item, i) => {
          if (!idSet.has(item.engram_id)) return;
          item.crypto.merkle_batch_id = batchId;
          item.crypto.ots_proof_path = otsProofPath;
          changed.add(i);
        });
        return { changed, out: changed.size };
      });
    }
    return updatedCount;
  }

  verifyPartition(role: AuthorRole): ChainVerificationResult {
    const { items, torn } = this.read(this.raw(role));
    const result = this.verifyItems(role, items);
    if (!torn) return result;
    return { ...result, valid: false, errors: [...result.errors, "The last line is torn: it is skipped, and set aside at the next write"] };
  }

  verifyItems(role: AuthorRole, items: Engram[]): ChainVerificationResult {
    const errors: string[] = [];
    let prevHash = GENESIS_PREV_HASH;
    let redactedCount = 0;

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.author_role !== role) {
        errors.push(`Row ${i} (${item.engram_id}): author_role=${item.author_role} in ${role} partition`);
      }
      if (item.crypto.prev_hash !== prevHash) {
        errors.push(`Row ${i} (${item.engram_id}): prev_hash mismatch`);
      }

      if (item.redacted) {
        redactedCount++;
        if (item.content !== null || item.crypto.salt !== null) {
          errors.push(`Row ${i} (${item.engram_id}): redacted entry still holds content or salt`);
        }
      } else {
        if (item.content === null || item.crypto.salt === null) {
          errors.push(`Row ${i} (${item.engram_id}): non-redacted entry missing content or salt`);
        } else {
          const expectedPayload = computePayloadHash(item.crypto.salt, item.content);
          if (expectedPayload !== item.crypto.payload_hash) {
            errors.push(`Row ${i} (${item.engram_id}): payload_hash mismatch`);
          }
        }
      }

      const expectedEnvelope = computeEnvelopeHash(prevHash, item, item.crypto.payload_hash);
      if (item.crypto.scrubbed_hash && !item.redacted) errors.push(`Row ${i} (${item.engram_id}): only a redacted record may have a cleaned header`);
      if (expectedEnvelope !== (item.crypto.scrubbed_hash ?? item.crypto.envelope_hash)) {
        errors.push(`Row ${i} (${item.engram_id}): envelope_hash mismatch`);
      }
      prevHash = item.crypto.envelope_hash;
    }

    return {
      author_role: role,
      valid: errors.length === 0,
      count: items.length,
      redacted_count: redactedCount,
      head_hash: prevHash,
      errors,
    };
  }

  verifyAll(): ChainVerificationResult[] {
    return (["self", "ai", "other"] as const).map((r) => this.verifyPartition(r));
  }
}
