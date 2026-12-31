import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { cosineInt8 } from "../index/embeddings.js";
import type { CortexIndex, SyncMetaRow } from "../index/sqlite.js";
import { normalizeSlug } from "../ingest/adapters/shared.js";
import { scrubSecrets } from "../ingest/scrubber.js";
import { tagBatch, type TagBatchOptions, type TagPrediction } from "./tagger.js";

export function resolveSyncMetaPath(cortexHomeDir: string): string {
  return join(cortexHomeDir, "_astral", "ledger", "ai", "sync-meta.ndjson");
}

function appendSyncMetaLine(filePath: string, row: SyncMetaRow): void {
  mkdirSync(dirname(filePath), { recursive: true });
  appendFileSync(filePath, JSON.stringify(row) + "\n", "utf8");
}

export interface SyncMetaCandidate {
  engram_id: string;
  project_slug: string | null;
}

/**
 * Persists inferred metadata strictly to `_astral/ledger/ai/sync-meta.ndjson` and SQLite `sync_meta`
 * after sanitizing `project_slug` and scrubbing any secret-like strings in `tags`.
 */
export function persistSyncMetaRows(
  index: CortexIndex,
  cortexHomeDir: string,
  candidates: SyncMetaCandidate[],
  predictions: TagPrediction[],
  opts?: { provenanceOverride?: SyncMetaRow["provenance"] },
): { sync_meta_path: string; records: SyncMetaRow[]; abstained: number; en_count: number; tl_mixed_count: number } {
  const syncMetaPath = resolveSyncMetaPath(cortexHomeDir);
  const now = new Date().toISOString();
  const records: SyncMetaRow[] = [];
  let abstained = 0;
  let enCount = 0;
  let tlCount = 0;

  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i]!;
    const p = predictions[i]!;
    if (p.abstained) abstained++;
    if (p.language_bucket === "tl-mixed") tlCount++;
    else enCount++;

    const slugScrub = c.project_slug ? scrubSecrets(c.project_slug) : null;
    // A project name that held a key, taken out now or when it was saved, is no project name.
    const safeSlug = slugScrub && slugScrub.summary.secrets_scrubbed === 0 && !/key[ -]removed/i.test(slugScrub.scrubbed) ? normalizeSlug(slugScrub.scrubbed) : null;
    const safeTags = p.tags.map((t) => scrubSecrets(t).scrubbed);

    const row: SyncMetaRow = {
      engram_id: c.engram_id,
      intent: p.intent,
      domain: p.domain,
      project_slug: safeSlug,
      tags: safeTags,
      language_bucket: p.language_bucket,
      top1: p.top1,
      margin: p.margin,
      abstained: p.abstained,
      inferred_synapses: [],
      provenance: opts?.provenanceOverride ?? p.provenance,
      model_id: p.model_id,
      ts: now,
    };
    appendSyncMetaLine(syncMetaPath, row);
    index.upsertSyncMeta(row);
    records.push(row);
  }

  return {
    sync_meta_path: syncMetaPath,
    records,
    abstained,
    en_count: enCount,
    tl_mixed_count: tlCount,
  };
}

export interface NormalizeReport {
  processed: number;
  abstained: number;
  en_count: number;
  tl_mixed_count: number;
  sync_meta_path: string;
  records: SyncMetaRow[];
}

/**
 * Option A raw-note normalization with 4-wall epistemic separation:
 * - Reads public, non-redacted, non-`layer:tool` engrams strictly READ-ONLY.
 * - NEVER modifies `engrams_self.ndjson` or any Vault `.md` file.
 * - Appends inferred metadata exclusively to `<cortexHome>/_astral/ledger/ai/sync-meta.ndjson`
 *   AND indexes it into the rebuildable `sync_meta` SQLite table.
 */
export async function normalizeBatch(
  index: CortexIndex,
  cortexHomeDir: string,
  opts: TagBatchOptions & {
    limit?: number;
    authorRole?: "self" | "ai" | "other";
    skipExisting?: boolean;
    provenanceOverride?: SyncMetaRow["provenance"];
  } = {},
): Promise<NormalizeReport> {
  const candidates = index.listPublicEngramsForTagging(opts.limit ?? 50, {
    authorRole: opts.authorRole,
    skipExisting: opts.skipExisting,
  });
  const syncMetaPath = resolveSyncMetaPath(cortexHomeDir);
  if (candidates.length === 0) {
    return {
      processed: 0,
      abstained: 0,
      en_count: 0,
      tl_mixed_count: 0,
      sync_meta_path: syncMetaPath,
      records: [],
    };
  }

  const texts = candidates.map((c) => `${c.title}\n${c.content}`);
  const predictions = await tagBatch(texts, opts);
  const persisted = persistSyncMetaRows(index, cortexHomeDir, candidates, predictions, {
    provenanceOverride: opts.provenanceOverride,
  });

  return {
    processed: persisted.records.length,
    abstained: persisted.abstained,
    en_count: persisted.en_count,
    tl_mixed_count: persisted.tl_mixed_count,
    sync_meta_path: persisted.sync_meta_path,
    records: persisted.records,
  };
}

export interface LinkReport {
  model_id: string;
  scanned: number;
  edges_added: number;
  mode: "vector" | "rules";
}

/**
 * Infers semantic synapses strictly within a single `model_id` vector space (or rules fallback).
 * Writes only `relation: "inferred"` edges in SQLite — never mutates ledger records.
 */
export function linkInferredSynapses(
  index: CortexIndex,
  modelId: string,
  opts?: { minCosine?: number; maxPerNode?: number; dims?: number; rulesOnly?: boolean },
): LinkReport {
  const minCosine = opts?.minCosine ?? 0.65;
  const maxPerNode = opts?.maxPerNode ?? 3;
  const vecs = opts?.rulesOnly ? [] : index.getEngramVectors(modelId, opts?.dims);

  if (vecs.length >= 2) {
    const targetDims = opts?.dims ?? vecs[0]!.dims;
    const sameSpace = vecs.filter((v) => v.dims === targetDims);
    let edgesAdded = 0;

    for (let i = 0; i < sameSpace.length; i++) {
      const a = sameSpace[i]!;
      const candidates: Array<{ target_id: string; weight: number }> = [];
      for (let j = 0; j < sameSpace.length; j++) {
        if (i === j) continue;
        const b = sameSpace[j]!;
        const sim = cosineInt8(a.quant, a.scale, b.quant, b.scale);
        if (sim >= minCosine) {
          candidates.push({ target_id: b.engram_id, weight: Number(sim.toFixed(4)) });
        }
      }
      candidates.sort((x, y) => y.weight - x.weight);
      for (const c of candidates.slice(0, maxPerNode)) {
        index.upsertSynapse(a.engram_id, c.target_id, "inferred", c.weight);
        edgesAdded++;
      }
    }
    return { model_id: modelId, scanned: sameSpace.length, edges_added: edgesAdded, mode: "vector" };
  }

  // Zero-AI rules fallback: link recent items sharing a project_slug and non-abstained domain in sync_meta
  const metaRows = index.listSyncMeta(200).filter((m) => m.domain && !m.abstained);
  let edgesAdded = 0;
  for (let i = 0; i < metaRows.length; i++) {
    const a = metaRows[i]!;
    let added = 0;
    for (let j = 0; j < metaRows.length && added < maxPerNode; j++) {
      if (i === j) continue;
      const b = metaRows[j]!;
      if (a.domain === b.domain && a.project_slug && a.project_slug === b.project_slug) {
        index.upsertSynapse(a.engram_id, b.engram_id, "inferred", 0.7);
        edgesAdded++;
        added++;
      }
    }
  }
  return { model_id: "rules-link-v1", scanned: metaRows.length, edges_added: edgesAdded, mode: "rules" };
}
