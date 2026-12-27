import type { CortexConfig, Engram, Folio } from "./types.js";
import { ensureCortexDirs, resolveCortexConfig } from "./config.js";
import { PartitionedLedger, type AppendEngramInput, type ChainVerificationResult } from "./ledger/store.js";
import { CortexIndex } from "./index/sqlite.js";
import { scrubSecrets } from "./ingest/scrubber.js";
import { ingestOfficialExport, type IngestReport } from "./ingest/unpacker.js";
import { createOtsBatch, type MerkleBatchResult } from "./proofs/merkle.js";
import { buildAndSaveFolio, type BuildFolioInput } from "./folio/folio.js";
import { McpPolicyService } from "./mcp/policy.js";

export class CortexEngine {
  readonly config: CortexConfig;
  readonly ledger: PartitionedLedger;
  readonly index: CortexIndex;
  readonly policy: McpPolicyService;

  constructor(overrides?: Partial<CortexConfig>) {
    this.config = resolveCortexConfig(overrides);
    ensureCortexDirs(this.config);
    this.ledger = new PartitionedLedger(this.config.ledgerDir, this.config.keyRef);
    this.index = new CortexIndex(this.config.dbPath);
    this.policy = new McpPolicyService(this.config, this.ledger, this.index);
  }

  close(): void {
    this.index.close();
  }

  append(input: AppendEngramInput): Engram {
    const titleScrub = scrubSecrets(input.title);
    const bodyScrub = scrubSecrets(input.content);
    const types = [...new Set([...titleScrub.summary.types, ...bodyScrub.summary.types])].sort();
    const count = titleScrub.summary.secrets_scrubbed + bodyScrub.summary.secrets_scrubbed;

    const engram = this.ledger.append({
      ...input,
      title: titleScrub.scrubbed,
      content: bodyScrub.scrubbed,
      redaction_summary: { secrets_scrubbed: count, types },
    });
    this.index.indexEngram(engram);
    return engram;
  }

  redact(engramId: string): Engram {
    const updated = this.ledger.redact(engramId);
    this.index.markRedacted(engramId);
    return updated;
  }

  async ingest(
    archivePath: string,
    platform: "chatgpt" | "claude" | "gemini",
    projectSlug: string | null = null,
  ): Promise<IngestReport> {
    return ingestOfficialExport(archivePath, platform, this.ledger, {
      project_slug: projectSlug,
      onEngram: (eng) => this.index.indexEngram(eng),
    });
  }

  anchorBatch(engramIds?: string[]): MerkleBatchResult {
    const targets = engramIds
      ? engramIds.map((id) => this.ledger.getById(id)).filter((e): e is Engram => Boolean(e))
      : this.ledger.readAll();
    if (targets.length === 0) {
      throw new Error("No Engrams available to anchor in Merkle batch");
    }
    const hashes = targets.map((e) => e.crypto.envelope_hash);
    const batch = createOtsBatch(hashes, this.config.proofsDir);
    this.ledger.attachProof(targets.map((e) => e.engram_id), batch.batch_id, batch.ots_path);
    return batch;
  }

  createFolio(input: BuildFolioInput): Folio {
    return buildAndSaveFolio(input, this.ledger, this.index, this.config.vaultDir);
  }

  verifyChains(): ChainVerificationResult[] {
    return this.ledger.verifyAll();
  }
}
