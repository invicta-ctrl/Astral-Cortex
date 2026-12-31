import { verifyFolioCitations, type CitationValidationResult } from "../folio/folio.js";
import { scrubSecrets, type ScrubResult } from "../ingest/scrubber.js";
import type { ChainVerificationResult, PartitionedLedger } from "../ledger/store.js";
import type { AuthorRole, Engram, FolioSection } from "../types.js";

const ENGRAM_ID_RE = /^eng_[0-9A-HJKMNP-TV-Z]{26}$/;
const VALID_ROLES = new Set<AuthorRole>(["self", "ai", "other"]);

export interface SchemaCheckResult {
  valid: boolean;
  errors: string[];
}

/** Tier 1 Checker: Deterministic secret scrubbing before any disk write. */
export class SecretScrubber {
  scrub(text: string): ScrubResult {
    return scrubSecrets(text);
  }
}

/** Tier 1 Checker: Strict schema validation for Engrams and incoming records. */
export class SchemaChecker {
  checkEngram(record: Partial<Engram>): SchemaCheckResult {
    const errors: string[] = [];
    if (!record.engram_id || !ENGRAM_ID_RE.test(record.engram_id)) {
      errors.push(`Invalid engram_id: "${String(record.engram_id ?? "")}"`);
    }
    if (!record.author_role || !VALID_ROLES.has(record.author_role)) {
      errors.push(`Invalid author_role: "${String(record.author_role ?? "")}"`);
    }
    if (record.shelf !== "kept" && record.shelf !== "saved") {
      errors.push(`Invalid shelf: "${String(record.shelf ?? "")}"`);
    }
    if (typeof record.title !== "string" || record.title.trim().length === 0) {
      errors.push("Missing non-empty title");
    }
    if (!record.redacted && typeof record.content !== "string") {
      errors.push("Non-redacted Engram must carry string content");
    }
    return { valid: errors.length === 0, errors };
  }
}

/** Tier 1 Checker: Enforces mandatory citations and rejects `ai` citations inside `self` sections. */
export class CitationVerifier {
  verify(
    sections: FolioSection[],
    resolveEngram: (engramId: string) => (Pick<Engram, "author_role" | "private" | "redacted"> & { origin?: string | null; pasted_mixed_override?: boolean; tags?: readonly string[] }) | null,
  ): CitationValidationResult {
    return verifyFolioCitations(sections, resolveEngram);
  }
}

/** Tier 1 Checker: Verifies SHA-256 partition hash chains across the ledger. */
export class HashChainChecker {
  verifyAll(ledger: PartitionedLedger): { all_valid: boolean; partitions: ChainVerificationResult[] } {
    const partitions = ledger.verifyAll();
    return { all_valid: partitions.every((p) => p.valid), partitions };
  }
}
