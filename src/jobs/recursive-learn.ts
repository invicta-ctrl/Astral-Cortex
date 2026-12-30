import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { cosineInt8 } from "../index/embeddings.js";
import type { CortexIndex, LearningFeedbackRow, SyncMetaRow } from "../index/sqlite.js";
import { hasSystemReadmeFrontmatter } from "../workers/tier2-indexers.js";
import { GRANITE_MODEL_ID } from "./config.js";
import { persistSyncMetaRows, resolveSyncMetaPath } from "./normalizer.js";
import { CALIBRATION_MIN_MARGIN, CALIBRATION_MIN_TOP1, tagBatch, type TagBatchOptions } from "./tagger.js";

/** Hard mathematical stability constants for self-learning. */
export const LEARNING_MAX_GAIN = 0.2;
export const LEARNING_HALF_LIFE_DAYS = 10;
export const LEARNING_MIN_HALF_LIFE_DAYS = 7;
export const LEARNING_MAX_HALF_LIFE_DAYS = 14;
export const LEARNING_EXPLORATION_RATE = 0.08;
export const LEARNING_STEP_SIZE = 0.04;

export const RECURSIVE_MAX_HOPS = 2;
export const MIN_INFERRED_WEIGHT = 0.35;
export const CLUSTER_MIN_NOTES = 3;
export const MAX_HOP1_NEIGHBORS = 3;

const DAY_MS = 86_400_000;

export type LearningAction = "pin" | "dismiss";

export interface LearningFeedbackEvent {
  action: LearningAction;
  ts: string | number;
  engram_id?: string | null;
  reason?: string | null;
}

export interface OutcomeCalibration {
  gain: number;
  threshold_offset: number;
  pins: number;
  dismisses: number;
  total: number;
  half_life_days: number;
  max_gain: number;
  exploration_rate: number;
  ucb1_bonus: number;
  effective_min_top1: number;
  effective_min_margin: number;
}

export interface ClusterProposal {
  cluster_key: string;
  kind: "project_slug" | "domain" | "topic";
  member_ids: string[];
  note_count: number;
  proposed_at: string;
}

export interface RecursiveEnrichmentOptions extends TagBatchOptions {
  /** Explicit seed engram IDs (new `zone: "raw"` items). If omitted, selects untagged public raw engrams. */
  engramIds?: readonly string[];
  /** Maximum seed items to enrich in Hop 1 when `engramIds` is omitted. */
  limit?: number;
  /** Active embedding model_id (vectors strictly isolated to this model_id + dims). */
  modelId?: string;
  /** Disable vector lookup and use deterministic TF-IDF/tag fallback. */
  rulesOnly?: boolean;
  /** Weak inferred synapse pruning threshold (default 0.35). */
  minInferredWeight?: number;
  /** Minimum connected notes sharing project_slug/domain/topic to propose a cluster (default 3). */
  clusterMinNotes?: number;
  /** Max inferred neighbors linked per Hop-1 node (default 3). */
  maxNeighbors?: number;
  /** Clock override for deterministic tests. */
  nowMs?: number;
}

export interface RecursiveEnrichmentReport {
  max_hops: number;
  hops_executed: number;
  visited_count: number;
  cycle_guarded: boolean;
  hop1_enriched: string[];
  hop2_inspected: string[];
  synapses_added: number;
  synapses_pruned: number;
  cluster_proposals: ClusterProposal[];
  calibration: OutcomeCalibration;
  elapsed_ms: number;
  sync_meta_path: string;
}

/** Strictly clamps an adjustment gain to `[-maxGain, +maxGain]` with `maxGain <= LEARNING_MAX_GAIN` (`0.20`). */
export function clampGain(value: number, maxGain = LEARNING_MAX_GAIN): number {
  const cap = Number.isFinite(maxGain) && maxGain > 0
    ? Math.min(LEARNING_MAX_GAIN, Math.abs(maxGain))
    : LEARNING_MAX_GAIN;
  if (!Number.isFinite(value)) return 0;
  if (value > cap) return Number(cap.toFixed(6));
  if (value < -cap) return Number((-cap).toFixed(6));
  return Number(value.toFixed(6));
}

function clampHalfLife(days: number): number {
  if (!Number.isFinite(days)) return LEARNING_HALF_LIFE_DAYS;
  return Math.min(LEARNING_MAX_HALF_LIFE_DAYS, Math.max(LEARNING_MIN_HALF_LIFE_DAYS, days));
}

/** Exponentially decays an adjustment gain smoothly back toward neutral `0.0` (half-life 7..14 days, default 10). */
export function decayTowardNeutral(
  gain: number,
  elapsedDays: number,
  halfLifeDays = LEARNING_HALF_LIFE_DAYS,
  maxGain = LEARNING_MAX_GAIN,
): number {
  const g = clampGain(gain, maxGain);
  const dt = Number.isFinite(elapsedDays) && elapsedDays > 0 ? elapsedDays : 0;
  const hl = clampHalfLife(halfLifeDays);
  if (dt === 0 || g === 0) return g;
  return Number((g * Math.pow(0.5, dt / hl)).toFixed(6));
}

/**
 * Bounded UCB1 exploration bonus so dampened items always get re-probed.
 * Scales with `explorationRate` (default 0.08) and never exceeds `maxGain`.
 */
export function ucb1Bonus(
  totalTrials: number,
  itemTrials: number,
  explorationRate = LEARNING_EXPLORATION_RATE,
  maxGain = LEARNING_MAX_GAIN,
): number {
  const cap = Number.isFinite(maxGain) && maxGain > 0
    ? Math.min(LEARNING_MAX_GAIN, Math.abs(maxGain))
    : LEARNING_MAX_GAIN;
  const rate = Number.isFinite(explorationRate) && explorationRate > 0 ? explorationRate : LEARNING_EXPLORATION_RATE;
  const total = Math.max(1, Number.isFinite(totalTrials) ? totalTrials : 1);
  if (!Number.isFinite(itemTrials) || itemTrials <= 0) {
    return Number(Math.min(cap, rate * 2).toFixed(6));
  }
  const raw = rate * Math.sqrt(Math.log(total + 1) / itemTrials);
  return Number(Math.min(cap, Math.max(0, raw)).toFixed(6));
}

/** Epsilon-greedy exploration check using configured rate (default 0.08). */
export function shouldExplore(explorationRate = LEARNING_EXPLORATION_RATE, rng: () => number = Math.random): boolean {
  const rate = Number.isFinite(explorationRate) ? Math.min(1, Math.max(0, explorationRate)) : LEARNING_EXPLORATION_RATE;
  return rng() < rate;
}

function toEpochMs(ts: string | number): number {
  if (typeof ts === "number" && Number.isFinite(ts)) return ts;
  const parsed = Date.parse(String(ts));
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Pure chronological outcome calibration with step-by-step clamped accumulation and
 * neutral exponential half-life decay.
 * - `pin` (positive outcome) nudges gain upward (`+stepSize`).
 * - `dismiss` (negative outcome) nudges gain downward (`-stepSize`).
 * - 20 consecutive failures clamp strictly at `-0.20` and decay smoothly to `~0.0`.
 */
export function computeOutcomeCalibration(
  events: readonly LearningFeedbackEvent[],
  nowMs = Date.now(),
  opts?: {
    maxGain?: number;
    halfLifeDays?: number;
    explorationRate?: number;
    stepSize?: number;
    baseMinTop1?: number;
    baseMinMargin?: number;
    totalTrials?: number;
  },
): OutcomeCalibration {
  const maxGain = Number.isFinite(opts?.maxGain) && (opts?.maxGain ?? 0) > 0
    ? Math.min(LEARNING_MAX_GAIN, Math.abs(opts!.maxGain!))
    : LEARNING_MAX_GAIN;
  const halfLifeDays = clampHalfLife(opts?.halfLifeDays ?? LEARNING_HALF_LIFE_DAYS);
  const explorationRate = opts?.explorationRate ?? LEARNING_EXPLORATION_RATE;
  const stepSize = opts?.stepSize ?? LEARNING_STEP_SIZE;
  const baseMinTop1 = opts?.baseMinTop1 ?? CALIBRATION_MIN_TOP1;
  const baseMinMargin = opts?.baseMinMargin ?? CALIBRATION_MIN_MARGIN;

  const sorted = events
    .map((e) => ({ action: e.action, tsMs: toEpochMs(e.ts) }))
    .sort((a, b) => a.tsMs - b.tsMs);

  let pins = 0;
  let dismisses = 0;
  let gain = 0;
  let lastTs = sorted[0]?.tsMs ?? nowMs;

  for (const ev of sorted) {
    const dtDays = Math.max(0, (ev.tsMs - lastTs) / DAY_MS);
    if (dtDays > 0) gain = decayTowardNeutral(gain, dtDays, halfLifeDays, maxGain);
    if (ev.action === "pin") {
      pins++;
      gain = clampGain(gain + stepSize, maxGain);
    } else {
      dismisses++;
      gain = clampGain(gain - stepSize, maxGain);
    }
    lastTs = ev.tsMs;
  }

  const finalDtDays = Math.max(0, (nowMs - lastTs) / DAY_MS);
  if (finalDtDays > 0) {
    gain = decayTowardNeutral(gain, finalDtDays, halfLifeDays, maxGain);
  }
  gain = clampGain(gain, maxGain);

  // Repeated dismissals (negative gain) raise the confidence threshold offset (stricter).
  // Repeated pins (positive gain) lower it slightly (more recall), always strictly within [-0.20, +0.20].
  const thresholdOffset = clampGain(-gain, maxGain);
  const effectiveMinTop1 = Number(Math.min(0.95, Math.max(0.35, baseMinTop1 + thresholdOffset)).toFixed(4));
  const effectiveMinMargin = Number(Math.min(0.5, Math.max(0.05, baseMinMargin + thresholdOffset * 0.25)).toFixed(4));
  const total = pins + dismisses;
  const bonus = ucb1Bonus(opts?.totalTrials ?? Math.max(1, total), total, explorationRate, maxGain);

  return {
    gain,
    threshold_offset: thresholdOffset,
    pins,
    dismisses,
    total,
    half_life_days: halfLifeDays,
    max_gain: maxGain,
    exploration_rate: explorationRate,
    ucb1_bonus: bonus,
    effective_min_top1: effectiveMinTop1,
    effective_min_margin: effectiveMinMargin,
  };
}

/** Records user `pin` / `dismiss` feedback in SQLite and returns the refreshed calibration. */
export function recordLearningOutcome(
  index: CortexIndex,
  input: {
    action: LearningAction;
    engram_id?: string | null;
    scope?: string;
    reason?: string | null;
    ts?: string;
  },
  opts?: Parameters<typeof computeOutcomeCalibration>[2],
): { recorded: LearningFeedbackRow; calibration: OutcomeCalibration } {
  const scope = input.scope ?? "tagger";
  const recorded = index.recordLearningFeedback({
    action: input.action,
    engram_id: input.engram_id ?? null,
    scope,
    reason: input.reason ?? null,
    ts: input.ts,
  });
  const nowMs = input.ts ? toEpochMs(input.ts) : Date.now();
  const calibration = getCalibratedThresholds(index, { ...opts, scope, nowMs });
  return { recorded, calibration };
}

/** Reads SQLite feedback history and computes bounded, decayed tagger calibration thresholds. */
export function getCalibratedThresholds(
  index: CortexIndex,
  opts?: Parameters<typeof computeOutcomeCalibration>[2] & { scope?: string; nowMs?: number },
): OutcomeCalibration {
  const rows = index.listLearningFeedback(opts?.scope ?? "tagger", 500);
  return computeOutcomeCalibration(rows, opts?.nowMs ?? Date.now(), opts);
}

interface PublicCandidate {
  engram_id: string;
  title: string;
  content: string;
  tags: string[];
  project_slug: string | null;
}

const STOP_WORDS = new Set([
  "the", "and", "for", "that", "this", "with", "from", "are", "was", "were", "have", "has",
  "had", "not", "but", "you", "your", "can", "will", "just", "into", "about", "our", "all",
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9-]+/)
    .filter((t) => t.length >= 3 && !STOP_WORDS.has(t));
}

function tokenSetJaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const t of small) if (large.has(t)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

const NON_RAW_ZONE_TAGS = new Set(["zone:organized", "zone:archive", "zone:system"]);
const FM_BLOCK_RE = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const FM_NON_RAW_ZONE_RE = /^zone\s*:\s*["']?(?:organized|archive|system)["']?(?:\s+#.*)?\s*$/im;

function hasNonRawZone(tags: readonly string[], content: string | null | undefined): boolean {
  if (tags.some((t) => NON_RAW_ZONE_TAGS.has(t.toLowerCase()))) {
    return true;
  }
  if (!content) return false;
  const fmMatch = content.match(FM_BLOCK_RE);
  if (!fmMatch || !fmMatch[1]) return false;
  return FM_NON_RAW_ZONE_RE.test(fmMatch[1]);
}

function isExcludedCandidate(tags: readonly string[], content: string | null | undefined): boolean {
  if (tags.some((t) => {
    const low = t.toLowerCase();
    return low === "layer:tool" || low === "system:readme" || low === "index:false";
  })) {
    return true;
  }
  return hasSystemReadmeFrontmatter(content);
}

function readCandidate(index: CortexIndex, engramId: string): PublicCandidate | null {
  const row = index.getPublicEngram(engramId);
  if (!row || row.content === null || row.content === undefined) return null;
  let tags: string[] = [];
  try {
    tags = JSON.parse(String(row.tags_json ?? "[]")) as string[];
  } catch {
    tags = [];
  }
  const content = String(row.content);
  if (isExcludedCandidate(tags, content)) return null;
  return {
    engram_id: String(row.engram_id),
    title: String(row.title ?? ""),
    content,
    tags,
    project_slug: row.project_slug ? String(row.project_slug) : null,
  };
}

function detectClusters(
  index: CortexIndex,
  visitedIds: readonly string[],
  syncMetaById: Map<string, SyncMetaRow>,
  minNotes: number,
  nowIso: string,
): ClusterProposal[] {
  const byProject = new Map<string, Set<string>>();
  const byDomain = new Map<string, Set<string>>();
  const byTopic = new Map<string, Set<string>>();

  const add = (map: Map<string, Set<string>>, key: string, id: string) => {
    const norm = key.trim().toLowerCase();
    if (!norm || norm === "abstain" || norm === "general") return;
    let set = map.get(norm);
    if (!set) {
      set = new Set();
      map.set(norm, set);
    }
    set.add(id);
  };

  for (const id of visitedIds) {
    const cand = readCandidate(index, id);
    if (!cand) continue;
    const meta = syncMetaById.get(id) ?? index.getSyncMeta(id);
    const projectSlug = cand.project_slug ?? meta?.project_slug ?? null;
    if (projectSlug) add(byProject, projectSlug, id);
    if (meta?.domain) add(byDomain, meta.domain, id);
    for (const tag of [...cand.tags, ...(meta?.tags ?? [])]) {
      const low = tag.toLowerCase();
      if (low.startsWith("lang:") || low.startsWith("intent:") || low.startsWith("layer:") || low.startsWith("account:")) continue;
      if (low.startsWith("domain:")) {
        add(byDomain, low.slice("domain:".length), id);
        continue;
      }
      if (low.startsWith("topic:")) add(byTopic, low.slice("topic:".length), id);
      else if (low.length >= 3) add(byTopic, low, id);
    }
  }

  const proposals: ClusterProposal[] = [];
  const emit = (kind: ClusterProposal["kind"], map: Map<string, Set<string>>) => {
    for (const [key, members] of map.entries()) {
      if (members.size >= minNotes) {
        proposals.push({
          cluster_key: `${kind}:${key}`,
          kind,
          member_ids: [...members].sort(),
          note_count: members.size,
          proposed_at: nowIso,
        });
      }
    }
  };
  emit("project_slug", byProject);
  emit("domain", byDomain);
  emit("topic", byTopic);
  proposals.sort((a, b) => b.note_count - a.note_count || a.cluster_key.localeCompare(b.cluster_key));
  return proposals;
}

/**
 * Bounded 2-hop recursive enrichment for new `zone: "raw"` items.
 * - Hop 1: Option A normalize + tag (writes to `sync_meta` / `sync-meta.ndjson`, never `engrams_self.ndjson`)
 *          and link top-3 inferred neighbors (single `model_id` vector space or TF-IDF/tags fallback).
 * - Hop 2 (HARD STOP): inspect Hop-1 neighbors ONLY:
 *          1. detect emerging project clusters (>= 3 connected notes -> proposal only, never creates Vault folders)
 *          2. prune weak `inferred` synapses (< 0.35), strictly preserving `authored` and `provenance` edges.
 */
export async function runRecursiveEnrichment(
  index: CortexIndex,
  cortexHomeDir: string,
  opts: RecursiveEnrichmentOptions = {},
): Promise<RecursiveEnrichmentReport> {
  const t0 = performance.now();
  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const modelId = opts.modelId ?? GRANITE_MODEL_ID;
  const minWeight = opts.minInferredWeight ?? MIN_INFERRED_WEIGHT;
  const clusterMinNotes = Math.max(2, opts.clusterMinNotes ?? CLUSTER_MIN_NOTES);
  const maxNeighbors = Math.max(1, Math.min(opts.maxNeighbors ?? MAX_HOP1_NEIGHBORS, 10));
  const syncMetaPath = resolveSyncMetaPath(cortexHomeDir);

  const calibration = getCalibratedThresholds(index, {
    nowMs,
    baseMinTop1: opts.minTop1 ?? CALIBRATION_MIN_TOP1,
    baseMinMargin: opts.minMargin ?? CALIBRATION_MIN_MARGIN,
  });

  // Resolve Hop-1 seed items (strictly `zone: "raw"` items; reject organized/archive/system zones).
  const seedLimit = opts.limit ?? 20;
  let seeds: PublicCandidate[];
  if (opts.engramIds && opts.engramIds.length > 0) {
    seeds = [];
    const seenSeed = new Set<string>();
    for (const id of opts.engramIds) {
      if (seenSeed.has(id)) continue;
      seenSeed.add(id);
      const c = readCandidate(index, id);
      if (c && !hasNonRawZone(c.tags, c.content)) seeds.push(c);
    }
  } else {
    seeds = index
      .listPublicEngramsForTagging(Math.min(seedLimit * 3, 500), { skipExisting: true })
      .filter((r) => !hasNonRawZone(r.tags, r.content))
      .slice(0, seedLimit)
      .map((r) => ({
        engram_id: r.engram_id,
        title: r.title,
        content: r.content,
        tags: r.tags,
        project_slug: r.project_slug,
      }));
  }

  if (seeds.length === 0) {
    return {
      max_hops: RECURSIVE_MAX_HOPS,
      hops_executed: 0,
      visited_count: 0,
      cycle_guarded: false,
      hop1_enriched: [],
      hop2_inspected: [],
      synapses_added: 0,
      synapses_pruned: 0,
      cluster_proposals: [],
      calibration,
      elapsed_ms: Number((performance.now() - t0).toFixed(3)),
      sync_meta_path: syncMetaPath,
    };
  }

  const visited = new Set<string>();
  const hop1Ids: string[] = [];
  const hop2Ids: string[] = [];
  const syncMetaById = new Map<string, SyncMetaRow>();
  let cycleGuarded = false;
  let synapsesAdded = 0;

  // --- HOP 1: normalize + tag (Option A) + link top-3 inferred neighbors ---
  const tagTexts = seeds.map((s) => `${s.title}\n${s.content}`);
  const preds = await tagBatch(tagTexts, {
    ...opts,
    mode: opts.rulesOnly ? "rules" : (opts.mode ?? "hybrid"),
    allowOnnx: opts.rulesOnly ? false : opts.allowOnnx,
    minTop1: calibration.effective_min_top1,
    minMargin: calibration.effective_min_margin,
  });

  const persisted = persistSyncMetaRows(index, cortexHomeDir, seeds, preds);
  for (const rec of persisted.records) {
    syncMetaById.set(rec.engram_id, rec);
  }

  // Build neighbor pool strictly from active single model_id vectors OR public TF-IDF/tags pool.
  const vecRows = opts.rulesOnly ? [] : index.getEngramVectors(modelId);
  const vecById = new Map(vecRows.map((v) => [v.engram_id, v]));
  const poolRows = index.listPublicEngramsForTagging(200, { skipExisting: false });
  const tokenPool = new Map<string, { tokens: Set<string>; projectSlug: string | null; domain: string | null }>();
  for (const p of poolRows) {
    const meta = syncMetaById.get(p.engram_id) ?? index.getSyncMeta(p.engram_id);
    const toks = new Set([...tokenize(`${p.title} ${p.content}`), ...p.tags.map((t) => t.toLowerCase())]);
    tokenPool.set(p.engram_id, { tokens: toks, projectSlug: p.project_slug, domain: meta?.domain ?? null });
  }

  for (const seed of seeds) {
    if (visited.has(seed.engram_id)) {
      cycleGuarded = true;
      continue;
    }
    visited.add(seed.engram_id);
    hop1Ids.push(seed.engram_id);

    const scored: Array<{ target_id: string; weight: number }> = [];
    const seedVec = vecById.get(seed.engram_id);
    if (seedVec) {
      for (const other of vecRows) {
        if (other.engram_id === seed.engram_id || other.dims !== seedVec.dims) continue;
        const sim = cosineInt8(seedVec.quant, seedVec.scale, other.quant, other.scale);
        if (Number.isFinite(sim) && sim >= minWeight) {
          scored.push({ target_id: other.engram_id, weight: Number(sim.toFixed(4)) });
        }
      }
    } else {
      const seedEntry = tokenPool.get(seed.engram_id) ?? {
        tokens: new Set([...tokenize(`${seed.title} ${seed.content}`), ...seed.tags.map((t) => t.toLowerCase())]),
        projectSlug: seed.project_slug,
        domain: syncMetaById.get(seed.engram_id)?.domain ?? null,
      };
      for (const [otherId, other] of tokenPool.entries()) {
        if (otherId === seed.engram_id) continue;
        const lex = tokenSetJaccard(seedEntry.tokens, other.tokens);
        const bonus =
          (seedEntry.projectSlug && seedEntry.projectSlug === other.projectSlug ? 0.25 : 0) +
          (seedEntry.domain && seedEntry.domain === other.domain ? 0.15 : 0);
        const weight = Math.min(0.95, lex * 0.8 + bonus);
        if (weight >= minWeight) {
          scored.push({ target_id: otherId, weight: Number(weight.toFixed(4)) });
        }
      }
    }

    scored.sort((a, b) => b.weight - a.weight || a.target_id.localeCompare(b.target_id));
    for (const edge of scored.slice(0, maxNeighbors)) {
      index.upsertSynapse(seed.engram_id, edge.target_id, "inferred", edge.weight);
      synapsesAdded++;
    }
  }

  // --- HOP 2 (HARD STOP): inspect Hop-1 neighbors ONLY; NEVER recurse to Hop 3 ---
  const hop2Seen = new Set<string>();
  for (const h1Id of hop1Ids) {
    const edges = index.getWrittenNeighbors(h1Id);
    for (const edge of edges) {
      const other = edge.source_id === h1Id ? edge.target_id : edge.source_id;
      if (visited.has(other)) {
        cycleGuarded = true;
        continue;
      }
      if (!hop2Seen.has(other)) {
        hop2Seen.add(other);
        visited.add(other);
        hop2Ids.push(other);
      }
    }
  }

  // Detect any cyclic edge inside Hop-2 subgraph without expanding further (hard stop).
  for (const h2Id of hop2Ids) {
    for (const edge of index.getWrittenNeighbors(h2Id)) {
      const other = edge.source_id === h2Id ? edge.target_id : edge.source_id;
      if (visited.has(other)) cycleGuarded = true;
    }
  }

  // Action 1: Detect emerging project clusters (>= 3 connected notes) -> proposal only.
  const clusterProposals = detectClusters(index, [...visited], syncMetaById, clusterMinNotes, nowIso);
  if (clusterProposals.length > 0) {
    mkdirSync(dirname(syncMetaPath), { recursive: true });
    for (const prop of clusterProposals) {
      appendFileSync(syncMetaPath, JSON.stringify({ type: "cluster_proposal", ...prop }) + "\n", "utf8");
    }
  }

  // Action 2: Prune weak `inferred` synapses (< 0.35), strictly preserving `authored` and `provenance`.
  const synapsesPruned = index.pruneWeakInferredSynapses(minWeight, [...visited]);

  const hopsExecuted = hop2Ids.length > 0 ? 2 : 1;

  return {
    max_hops: RECURSIVE_MAX_HOPS,
    hops_executed: hopsExecuted,
    visited_count: visited.size,
    cycle_guarded: cycleGuarded,
    hop1_enriched: hop1Ids,
    hop2_inspected: hop2Ids,
    synapses_added: synapsesAdded,
    synapses_pruned: synapsesPruned,
    cluster_proposals: clusterProposals,
    calibration,
    elapsed_ms: Number((performance.now() - t0).toFixed(3)),
    sync_meta_path: syncMetaPath,
  };
}
