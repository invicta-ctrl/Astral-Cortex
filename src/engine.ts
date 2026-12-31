import type {
  CortexConfig,
  Engram,
  Folio,
  IngestSessionInput,
  Proposal,
  SaveResearchInput,
  SourcePlatform,
} from "./types.js";
import { ensureCortexDirs, resolveCortexConfig } from "./config.js";
import { assertNotMoved } from "./home.js";
import { sha256Hex } from "./ledger/crypto.js";
import { makeProposalId } from "./ledger/ulid.js";
import { PartitionedLedger, cleanedInto, type AppendEngramInput, type ChainVerificationResult } from "./ledger/store.js";
import { CortexIndex } from "./index/sqlite.js";
import { scrubSecrets, withoutKeys } from "./ingest/scrubber.js";
import { removeSecrets, withoutSecrets } from "./secrets.js";
import { classifyAndStoreSingleProvenance } from "./ingest/provenance.js";
import { ingestOfficialExport, type ExportProvider, type IngestReport } from "./ingest/unpacker.js";
import { capOtherContent, isNoiseMessage, normalizeTags, shortSessionTag, sourceTag } from "./ingest/adapters/shared.js";
import { createOtsBatch, type MerkleBatchResult } from "./proofs/merkle.js";
import { buildAndSaveFolio, type BuildFolioInput } from "./folio/folio.js";
import { McpPolicyService } from "./mcp/policy.js";

export type ArtifactType = "image" | "map" | "doc" | "spec" | "code" | "other";

export interface RegisterArtifactInput {
  project_slug: string;
  artifact_type: ArtifactType;
  location: string;
  summary: string;
  sha256?: string;
  meta?: Record<string, unknown>;
  source_app?: string;
}

export interface RegisterArtifactResult {
  engram_id: string;
  deduplicated: boolean;
  updated: boolean;
  bytes: number;
  sha256: string;
  project_slug: string;
}

const ARTIFACT_MAX_BYTES = 960;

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
    // Under the ledger's lock, so that a save waits for it (15 s at most) instead of finding the index busy (5 s).
    if (this.index.oldLookupRowsToDrop()) {
      try {
        this.ledger.withWriteLock(() => this.index.dropOldLookupRows());
      } catch (err) {
        console.error(`Cortex: the lookup rows of an older index were not dropped; the next opening tries again: ${removeSecrets(String(err)).text}`);
      }
    }
    this.policy = new McpPolicyService(this.config, this.ledger, this.index, this);
  }

  close(): void {
    this.index.close();
  }

  append(input: AppendEngramInput): Engram {
    assertNotMoved(this.config.homeDir);
    const normalizedSourceApp = typeof input.source_app === "string" ? input.source_app.trim() : input.source_app;
    const normalizedTags = input.tags ? input.tags.map((t) => t.trim()).filter(Boolean) : undefined;
    const engram = this.ledger.append(withoutKeys({ ...input, source_app: normalizedSourceApp, ...(normalizedTags ? { tags: normalizedTags } : {}) }));
    this.index.indexEngram(engram);
    // Live provenance classification & shingle indexing (skips private/redacted/system readmes).
    if (!engram.private && !engram.redacted && (engram.author_role === "self" || engram.author_role === "ai")) {
      try {
        this.index.withTransaction(() => classifyAndStoreSingleProvenance(this.index, engram));
      } catch (err) {
        // The record is saved and indexed: telling the caller it failed would have it saved again.
        console.error(`Cortex: the origin of ${engram.engram_id} was not recorded (backfill-provenance does it): ${removeSecrets(String(err)).text}`);
      }
    }
    return engram;
  }

  /**
   * Puts a cleaned copy in the place of each of these records and redacts it, a partition at a time, in the ledger first
   * and then in the index. `finishCleaning` puts the index right if this stops between the two.
   */
  replaceCleaned(ids: ReadonlySet<string>): number {
    assertNotMoved(this.config.homeDir);
    const originals: Engram[] = [];
    for (const role of ["self", "ai", "other"] as const) {
      const { copies, redacted } = this.ledger.replaceCleaned(role, ids, (old) => withoutKeys({
        author_role: old.author_role,
        shelf: old.shelf,
        source_platform: old.source_platform,
        source_app: old.source_app,
        source_conversation_id: old.source_conversation_id,
        created_at: old.created_at,
        private: old.private,
        title: old.title,
        content: old.content!,
        tags: old.tags,
        project_slug: old.project_slug,
        synapses: old.synapses,
      }));
      for (const e of copies) this.index.indexEngram(e);
      originals.push(...redacted);
    }
    // Before the originals are forgotten, which drops their bonds.
    this.index.repoint(cleanedInto(originals.length ? this.ledger.readAll() : []));
    for (const e of originals) this.forget(e);
    return originals.length;
  }

  /** What the ledger has redacted and the index still shows, or a cleaned copy the index does not have yet. */
  finishCleaning(): number {
    const records = this.ledger.readAll();
    const marks = this.index.listRecordMarks();
    const gone = new Set(records.filter((e) => e.redacted).map((e) => e.engram_id));
    const missing = records.filter((e) => !marks.has(e.engram_id) && !e.redacted && e.version_of && gone.has(e.version_of));
    const shown = records.filter((e) => e.redacted && marks.get(e.engram_id)?.redacted === false);
    for (const e of missing) this.index.indexEngram(e);
    this.index.repoint(cleanedInto(records));
    for (const e of shown) this.forget(e);
    return missing.length + shown.length;
  }

  private forget(redacted: Engram): void {
    this.index.markRedacted(redacted.engram_id);
    // A header cleaned of a key replaces the one the index holds.
    if (redacted.crypto.scrubbed_hash) this.index.indexEngram(redacted);
  }

  redact(engramId: string): Engram {
    assertNotMoved(this.config.homeDir);
    const updated = this.ledger.redact(engramId);
    this.forget(updated);
    // Redacting a note on purpose takes the cleaned copy that stands for it too.
    const copy = updated.crypto.cleaned_into;
    if (copy && this.ledger.getById(copy)?.redacted === false) this.redact(copy);
    return updated;
  }

  async ingest(
    archivePath: string,
    platform: ExportProvider = "auto",
    projectSlug: string | null = null,
  ): Promise<IngestReport> {
    assertNotMoved(this.config.homeDir);
    return ingestOfficialExport(archivePath, platform, this.ledger, {
      project_slug: projectSlug,
      cortexHome: this.config.homeDir,
      index: this.index,
    });
  }

  anchorBatch(engramIds?: string[]): MerkleBatchResult {
    assertNotMoved(this.config.homeDir);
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

  /**
   * Scenario A: Explicit "research & save" onto the `kept` shelf.
   * Atomically scrubs secrets, hard-separates user_prompt (self) and research_body+sources (ai)
   * linked by a provenance synapse, indexes in FTS5, flips matching Living Folios to stale,
   * and stages a cited HITL Folio update Proposal (never mutates Folio markdown directly).
   */
  saveResearch(
    input: SaveResearchInput,
    clientId = "cortex-engine",
  ): {
    deduplicated: boolean;
    self_engram_id: string;
    ai_engram_id: string;
    secrets_scrubbed: number;
    stale_folios: number;
    proposal: Proposal | null;
  } {
    return this.ledger.withWriteLock(() => {
      const selfKey = `research:${input.idempotency_key}:self`;
      const aiKey = `research:${input.idempotency_key}:ai`;
      const existingSelf = this.index.hasIdempotencyKey(selfKey);
      const existingAi = this.index.hasIdempotencyKey(aiKey);
      if (existingSelf && existingAi) {
        return {
          deduplicated: true,
          self_engram_id: existingSelf,
          ai_engram_id: existingAi,
          secrets_scrubbed: 0,
          stale_folios: 0,
          proposal: null,
        };
      }

      const platform = mapSourceAppToPlatform(input.source_app);
      const baseTags = [...new Set([...(input.tags ?? []), "research", "kept"])];

      const freshBefore = input.project_slug
        ? this.index.listFolios().filter((f) => f.project_slug === input.project_slug && f.status === "fresh").length
        : 0;

      const selfEng = this.append({
        author_role: "self",
        shelf: "kept",
        source_platform: platform,
        source_app: input.source_app,
        idempotency_key: selfKey,
        title: input.title,
        content: input.user_prompt,
        project_slug: input.project_slug ?? null,
        tags: baseTags,
      });

      const sourcesBlock = input.sources.length > 0
        ? `\n\nSources:\n${input.sources.map((s) => `- ${s}`).join("\n")}`
        : "";
      const aiEng = this.append({
        author_role: "ai",
        shelf: "kept",
        source_platform: platform,
        source_app: input.source_app,
        idempotency_key: aiKey,
        title: input.title,
        content: `${input.research_body}${sourcesBlock}`,
        project_slug: input.project_slug ?? null,
        tags: baseTags,
        synapses: [{ target_id: selfEng.engram_id, relation: "provenance", weight: 1.0 }],
      });

      const extraStale = input.project_slug ? this.index.markFoliosStaleForProject(input.project_slug) : 0;
      const staleFolios = Math.max(freshBefore, extraStale);

      // Stage a cited HITL Folio update Proposal without touching any Folio .md file on disk
      const targetFolioSlug = (input.project_slug ?? withoutSecrets(input.title).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48)) || "research";
      const proposal: Proposal = {
        proposal_id: makeProposalId(),
        client_id: clientId,
        action: "update_folio",
        status: "pending",
        created_at: new Date().toISOString(),
        payload: {
          folio_id: `fol_${targetFolioSlug}`,
          project_slug: input.project_slug ?? null,
          title: input.title,
          sections: [
            {
              id: "research-prompt",
              heading: "Owner Question",
              author_scope: "self",
              lines: [{ text: selfEng.title, citations: [selfEng.engram_id] }],
            },
            {
              id: "research-findings",
              heading: "AI Research Findings",
              author_scope: "ai",
              lines: [{ text: `${aiEng.title} (${input.sources.length} source(s))`, citations: [aiEng.engram_id] }],
            },
          ],
        },
      };
      this.index.saveProposal(proposal);

      const totalScrubbed =
        (selfEng.redaction_summary?.secrets_scrubbed ?? 0) +
        (aiEng.redaction_summary?.secrets_scrubbed ?? 0);

      return {
        deduplicated: false,
        self_engram_id: selfEng.engram_id,
        ai_engram_id: aiEng.engram_id,
        secrets_scrubbed: totalScrubbed,
        stale_folios: staleFolios,
        proposal,
      };
    });
  }

  /**
   * Scenario B: Auto-ingest conversation turns onto the `saved` shelf.
   * Idempotently deduplicates by (session_id, turn_index, content_hash), scrubs secrets,
   * partitions strictly by author_role, and indexes immediately into FTS5.
   */
  ingestSession(input: IngestSessionInput): {
    session_id: string;
    shelf: "saved";
    ingested_ids: string[];
    skipped_duplicates: number;
    secrets_scrubbed: number;
    skipped?: boolean;
  } {
    if (process.env.ASTRAL_CORTEX_SKIP_INGEST === "1") {
      return {
        session_id: input.session_id,
        shelf: "saved",
        ingested_ids: [],
        skipped_duplicates: 0,
        secrets_scrubbed: 0,
        skipped: true,
      };
    }

    // Its names go into tags and the duplicate key as well as into records.
    input = { ...input, ...withoutSecrets({ session_id: input.session_id, source_app: input.source_app, parent_session_id: input.parent_session_id, project_slug: input.project_slug }) };
    const platform = input.source_platform ?? mapSourceAppToPlatform(input.source_app);
    const ingestedIds: string[] = [];
    let skippedDuplicates = 0;
    let secretsScrubbed = 0;
    let prevEngramId: string | null = null;
    let linkedKeptAnchor = false;

    const keptAnchors = input.project_slug
      ? this.index.getKeptAnchorIdsForProject(input.project_slug, 3)
      : [];
    const parentAnchorId = input.parent_session_id
      ? this.index.getLatestEngramIdForSession(input.parent_session_id)
      : null;
    let linkedParentAnchor = false;

    const sorted = [...input.turns].sort((a, b) => a.turn_index - b.turn_index);
    const sessTag = shortSessionTag(input.session_id);
    const srcTag = sourceTag(input.source_app);
    this.ledger.withWriteLock(() => {
      this.index.withTransaction(() => {
        for (const turn of sorted) {
          const normalizedContent = turn.author_role === "other"
            ? capOtherContent(turn.content)
            : turn.content.trim();
          if (isNoiseMessage(normalizedContent)) {
            continue;
          }

          const contentHash = sha256Hex(normalizedContent);
          const idempKey = `session:${input.session_id}:${turn.turn_index}:${contentHash}`;

          const existingId = this.index.hasIdempotencyKey(idempKey);
          if (existingId) {
            skippedDuplicates++;
            prevEngramId = existingId;
            linkedKeptAnchor = true;
            linkedParentAnchor = true;
            continue;
          }

          const synapses: Array<{ target_id: string; relation: "authored" | "provenance" | "inferred"; weight: number }> = [];
          if (prevEngramId) {
            synapses.push({
              target_id: prevEngramId,
              relation: turn.author_role === "self" ? "authored" : "provenance",
              weight: 1.0,
            });
          }
          if (!linkedParentAnchor && parentAnchorId) {
            synapses.push({ target_id: parentAnchorId, relation: "inferred", weight: 0.5 });
            linkedParentAnchor = true;
          }
          if (!linkedKeptAnchor && keptAnchors.length > 0) {
            for (const targetId of keptAnchors) {
              synapses.push({ target_id: targetId, relation: "inferred", weight: 0.4 });
            }
            linkedKeptAnchor = true;
          }

          const hasExplicitLayer = (turn.tags ?? []).some((t) => t.startsWith("layer:"));
          const isCompactTool = turn.author_role === "other" && normalizedContent.startsWith("[Tool:");
          const defaultLayer = isCompactTool ? "layer:tool" : "layer:ai-session";
          const tags = normalizeTags([
            ...(hasExplicitLayer ? [] : [defaultLayer]),
            ...(turn.tags ?? []),
            srcTag,
            sessTag,
            `turn:${turn.turn_index}`,
          ]);

          const eng = this.append({
            author_role: turn.author_role,
            shelf: "saved",
            source_platform: platform,
            source_app: input.source_app,
            source_conversation_id: input.session_id,
            idempotency_key: idempKey,
            // No words here: a turn's shown title is made from its own words when it is indexed.
            title: `${input.source_app} session ${input.session_id} #${turn.turn_index}`,
            content: normalizedContent,
            created_at: turn.occurred_at,
            project_slug: input.project_slug ?? null,
            tags,
            synapses,
          });

          prevEngramId = eng.engram_id;
          ingestedIds.push(eng.engram_id);
          secretsScrubbed += eng.redaction_summary?.secrets_scrubbed ?? 0;
        }
      });
    });

    return {
      session_id: input.session_id,
      shelf: "saved",
      ingested_ids: ingestedIds,
      skipped_duplicates: skippedDuplicates,
      secrets_scrubbed: secretsScrubbed,
    };
  }

  /**
   * Registers a compact (<1 KB) artifact pointer card on `shelf: "saved"` with tag `layer:artifact`.
   * Never stores raw binary payloads; deduplicates by sha256 or normalized location without ledger spam.
   */
  registerArtifact(input: RegisterArtifactInput): RegisterArtifactResult {
    assertNotMoved(this.config.homeDir);
    // Cleaned first of all: what follows lowercases, hashes and writes the index, past the ledger's own cleaning.
    input = withoutSecrets(input);
    const slug = (input.project_slug || "general")
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "general";
    const loc = scrubSecrets(input.location.trim()).scrubbed.slice(0, 260);
    const locHash = sha256Hex(loc.toLowerCase()).slice(0, 16);
    const given = input.sha256?.trim().toLowerCase() ?? "";
    const contentSha = (/^[0-9a-f]{1,64}$/.test(given) ? given : sha256Hex(loc)).slice(0, 64);
    const cleanSummary = scrubSecrets(input.summary.trim().replace(/\s+/g, " ")).scrubbed.slice(0, 420);
    const compactMeta: Record<string, unknown> = {};
    if (input.meta && typeof input.meta === "object") {
      for (const [k, v] of Object.entries(input.meta).slice(0, 8)) {
        if (typeof v === "number" || typeof v === "boolean") compactMeta[k] = v;
        else if (typeof v === "string") compactMeta[k] = scrubSecrets(v).scrubbed.slice(0, 100);
        else if (Array.isArray(v)) compactMeta[k] = v.slice(0, 6).map((x) => scrubSecrets(String(x)).scrubbed.slice(0, 60));
      }
    }

    const cardObj = {
      artifact_type: input.artifact_type,
      location: loc,
      sha256: contentSha,
      summary: cleanSummary,
      ...(Object.keys(compactMeta).length ? { meta: compactMeta } : {}),
    };
    // The whole card once more: a key can also be the name of a field.
    let cardText = removeSecrets(JSON.stringify(cardObj)).text;
    if (Buffer.byteLength(cardText, "utf8") > ARTIFACT_MAX_BYTES) {
      cardObj.summary = cleanSummary.slice(0, 180);
      delete (cardObj as Record<string, unknown>).meta;
      cardText = removeSecrets(JSON.stringify(cardObj)).text.slice(0, ARTIFACT_MAX_BYTES);
    }

    const title = `[Artifact:${input.artifact_type}] ${loc.split(/[\\/]/).pop() || loc}`.slice(0, 140);
    const tags = normalizeTags([
      "layer:artifact",
      `artifact:${input.artifact_type}`,
      `sha:${contentSha.slice(0, 16)}`,
      `loc:${locHash}`,
      sourceTag(input.source_app ?? "astral-artifact"),
    ]);

    return this.ledger.withWriteLock(() => {
      const shaKey = `artifact:sha:${contentSha}`;
      const locKey = `artifact:loc:${locHash}`;
      const existingBySha = this.index.hasIdempotencyKey(shaKey);
      if (existingBySha) {
        return {
          engram_id: existingBySha,
          deduplicated: true,
          updated: false,
          bytes: Buffer.byteLength(cardText, "utf8"),
          sha256: contentSha,
          project_slug: slug,
        };
      }
      const existingByLoc = this.index.hasIdempotencyKey(locKey);
      if (existingByLoc) {
        // Update index pointer in-place so repeated edits to the same file never spam the append-only ledger.
        this.index.updateArtifactPointerIndex(existingByLoc, title, cardText, tags, slug);
        return {
          engram_id: existingByLoc,
          deduplicated: false,
          updated: true,
          bytes: Buffer.byteLength(cardText, "utf8"),
          sha256: contentSha,
          project_slug: slug,
        };
      }

      const idempKey = input.sha256 ? shaKey : locKey;
      const eng = this.append({
        author_role: "other",
        shelf: "saved",
        source_platform: "local",
        source_app: input.source_app ?? "astral-artifact",
        source_conversation_id: `artifacts:${slug}`,
        idempotency_key: idempKey,
        title,
        content: cardText,
        project_slug: slug,
        tags,
      });

      return {
        engram_id: eng.engram_id,
        deduplicated: false,
        updated: false,
        bytes: Buffer.byteLength(cardText, "utf8"),
        sha256: contentSha,
        project_slug: slug,
      };
    });
  }
}

function mapSourceAppToPlatform(sourceApp: string): SourcePlatform {
  const s = sourceApp.toLowerCase();
  if (s.includes("chatgpt") || s.includes("openai")) return "chatgpt";
  if (s.includes("claude")) return "claude";
  if (s.includes("gemini")) return "gemini";
  if (s.includes("memoria")) return "memoria";
  if (s.includes("router")) return "router";
  if (s.includes("antigravity")) return "antigravity";
  return "local";
}
