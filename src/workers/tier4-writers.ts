import { withoutSecrets } from "../secrets.js";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { renderStaticLivingFolio } from "../math/jaccard.js";
import type { Engram, FolioIntent } from "../types.js";
import { CitationVerifier } from "./tier1-checkers.js";

export const QUARANTINE_MAX_RETRIES = 5;

export function atomicWriteFile(destPath: string, content: string): void {
  mkdirSync(dirname(destPath), { recursive: true });
  const tmp = `${destPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, destPath);
}

/**
 * Tier 4 Atomic LedgerWriter with strict Dual-Layer Airgap:
 * - `ai` writes land EXCLUSIVELY inside `_astral/ledger/ai/` or `_astral/ai-brain/`
 * - `self` writes land inside `_astral/ledger/human/`
 * - `ai` is NEVER allowed to write into `00-Inbox`..`05-Folio` or `_astral/ledger/human/`.
 */
export class LedgerWriter {
  constructor(private readonly vaultDir: string) {}

  writeEngramRecord(engram: Engram): string {
    const bucket = engram.author_role === "self" ? "human" : "ai";
    const filename = engram.author_role === "self"
      ? "engrams_self.ndjson"
      : engram.author_role === "ai"
        ? "engrams_ai.ndjson"
        : "engrams_other.ndjson";

    const target = resolve(join(this.vaultDir, "_astral", "ledger", bucket, filename));
    const existing = existsSync(target) ? readFileSync(target, "utf8") : "";
    const next = existing + JSON.stringify(engram) + "\n";
    atomicWriteFile(target, next);
    return target;
  }

  writeAiBrainLesson(
    category: "playbooks" | "research" | "postmortems" | "sessions",
    slug: string,
    markdown: string,
  ): string {
    const cleanSlug = withoutSecrets(slug).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "lesson";
    const target = resolve(join(this.vaultDir, "_astral", "ai-brain", category, `${cleanSlug}.md`));
    const allowedRoot = resolve(join(this.vaultDir, "_astral", "ai-brain"));
    const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
    if (!norm(target).startsWith(norm(allowedRoot) + sep)) {
      throw new Error(`Dual-layer airgap violation: refused AI-brain write outside ${allowedRoot}`);
    }
    atomicWriteFile(target, withoutSecrets(markdown));
    return target;
  }
}

/**
 * Tier 4 Atomic FolioTemplateWriter:
 * Renders a static cited `Living-<slug>.md` into `05-Folio/` via temp-file-then-rename.
 * Verifies every citation via CitationVerifier before touching disk.
 */
export class FolioTemplateWriter {
  private readonly verifier = new CitationVerifier();

  constructor(private readonly vaultDir: string) {}

  writeStaticFolio(input: {
    slug: string;
    title: string;
    intent: FolioIntent;
    project_slug: string | null;
    engrams: readonly Engram[];
  }): { path: string; filename: string; deduplicated_count: number; cited_ids: string[] } {
    const rendered = renderStaticLivingFolio(input);
    const byId = new Map(input.engrams.map((e) => [e.engram_id, e]));

    // Verify section airgap before writing
    const selfEngrams = input.engrams.filter((e) => e.author_role === "self" && rendered.cited_ids.includes(e.engram_id));
    const aiEngrams = input.engrams.filter((e) => e.author_role === "ai" && rendered.cited_ids.includes(e.engram_id));
    const sections = [
      ...(selfEngrams.length > 0
        ? [{
            id: "self",
            heading: "Owner Notes",
            author_scope: "self" as const,
            lines: selfEngrams.map((e) => ({ text: e.title, citations: [e.engram_id] })),
          }]
        : []),
      ...(aiEngrams.length > 0
        ? [{
            id: "ai",
            heading: "AI Synthesis",
            author_scope: "ai" as const,
            lines: aiEngrams.map((e) => ({ text: e.title, citations: [e.engram_id] })),
          }]
        : []),
    ];

    const check = this.verifier.verify(sections, (id) => byId.get(id) ?? null);
    if (!check.valid) {
      throw new Error(`FolioTemplateWriter citation check failed: ${check.errors.join("; ")}`);
    }

    const dest = join(this.vaultDir, "05-Folio", rendered.filename);
    atomicWriteFile(dest, rendered.markdown);
    return {
      path: dest,
      filename: rendered.filename,
      deduplicated_count: rendered.deduplicated_count,
      cited_ids: rendered.cited_ids,
    };
  }
}

export interface QuarantineRecord {
  record_id: string;
  quarantined_at: string;
  retries: number;
  last_error: string;
  payload: unknown;
}

/**
 * Tier 4 QuarantineHandler:
 * Tracks per-record retry counts and isolates records into `_astral/queues/quarantine.jsonl`
 * after QUARANTINE_MAX_RETRIES (5) failed attempts.
 */
export class QuarantineHandler {
  private readonly retryCounts = new Map<string, number>();
  readonly quarantinePath: string;

  constructor(queueDirOrVaultDir: string, options?: { isQueueDir?: boolean }) {
    this.quarantinePath = options?.isQueueDir
      ? join(queueDirOrVaultDir, "quarantine.jsonl")
      : join(queueDirOrVaultDir, "_astral", "queues", "quarantine.jsonl");
  }

  recordFailure(
    recordId: string,
    payload: unknown,
    error: unknown,
  ): { quarantined: boolean; retries: number; quarantine_path: string } {
    const retries = (this.retryCounts.get(recordId) ?? 0) + 1;
    this.retryCounts.set(recordId, retries);
    const errMsg = error instanceof Error ? error.message : String(error);

    if (retries >= QUARANTINE_MAX_RETRIES) {
      const entry: QuarantineRecord = {
        record_id: recordId,
        quarantined_at: new Date().toISOString(),
        retries,
        last_error: errMsg,
        payload,
      };
      const existing = existsSync(this.quarantinePath) ? readFileSync(this.quarantinePath, "utf8") : "";
      atomicWriteFile(this.quarantinePath, existing + JSON.stringify(entry) + "\n");
      this.retryCounts.delete(recordId);
      return { quarantined: true, retries, quarantine_path: this.quarantinePath };
    }

    return { quarantined: false, retries, quarantine_path: this.quarantinePath };
  }

  listQuarantined(): QuarantineRecord[] {
    if (!existsSync(this.quarantinePath)) return [];
    const raw = readFileSync(this.quarantinePath, "utf8");
    const out: QuarantineRecord[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        out.push(JSON.parse(trimmed) as QuarantineRecord);
      } catch {
        // skip corrupted line
      }
    }
    return out;
  }
}
