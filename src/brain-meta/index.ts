import { createHash } from "node:crypto";

export * from "./spaces.js";

export const BRAIN_LOBES = [
  "frontal",
  "prefrontal",
  "parietal",
  "temporal",
  "occipital",
  "limbic",
  "cerebellar",
  "brainstem",
] as const;

export type BrainLobe = (typeof BRAIN_LOBES)[number];

export interface BrainRegionDef {
  id: string;
  lobe: BrainLobe;
  label: string;
}

/** 20 functional neuroanatomy regions distributed across 8 lobes. */
export const BRAIN_REGIONS_20: readonly BrainRegionDef[] = [
  // frontal (3)
  { id: "motor_cortex", lobe: "frontal", label: "Motor Cortex" },
  { id: "brocas_area", lobe: "frontal", label: "Broca's Area" },
  { id: "premotor_cortex", lobe: "frontal", label: "Premotor Cortex" },
  // prefrontal (3)
  { id: "dorsolateral_pfc", lobe: "prefrontal", label: "Dorsolateral PFC" },
  { id: "ventromedial_pfc", lobe: "prefrontal", label: "Ventromedial PFC" },
  { id: "orbitofrontal_cortex", lobe: "prefrontal", label: "Orbitofrontal Cortex" },
  // parietal (3)
  { id: "somatosensory_cortex", lobe: "parietal", label: "Somatosensory Cortex" },
  { id: "superior_parietal", lobe: "parietal", label: "Superior Parietal Lobule" },
  { id: "angular_gyrus", lobe: "parietal", label: "Angular Gyrus" },
  // temporal (3)
  { id: "auditory_cortex", lobe: "temporal", label: "Primary Auditory Cortex" },
  { id: "wernickes_area", lobe: "temporal", label: "Wernicke's Area" },
  { id: "fusiform_gyrus", lobe: "temporal", label: "Fusiform Gyrus" },
  // occipital (2)
  { id: "primary_visual_v1", lobe: "occipital", label: "Primary Visual Cortex (V1)" },
  { id: "visual_association_v2", lobe: "occipital", label: "Visual Association (V2)" },
  // limbic (3)
  { id: "hippocampus", lobe: "limbic", label: "Hippocampus" },
  { id: "amygdala", lobe: "limbic", label: "Amygdala" },
  { id: "anterior_cingulate", lobe: "limbic", label: "Anterior Cingulate Cortex" },
  // cerebellar (2)
  { id: "cerebellar_hemisphere", lobe: "cerebellar", label: "Cerebellar Hemisphere" },
  { id: "cerebellar_vermis", lobe: "cerebellar", label: "Cerebellar Vermis" },
  // brainstem (1)
  { id: "reticular_formation", lobe: "brainstem", label: "Reticular Formation" },
] as const;

export type SensoryNerve = "optic_nerve_II" | "cochlear_nerve_VIII";

export type OpenLoopBucket = "<1w" | "1-4w" | "1-3m" | ">3m";

export interface BrainNodePlacement {
  engram_id: string;
  hash64: string;
  lobe: BrainLobe;
  region: string;
  slot_index: number;
  slots_per_region: number;
  nerve: SensoryNerve | null;
}

const REGION_BY_ID = new Map<string, BrainRegionDef>(BRAIN_REGIONS_20.map((r) => [r.id, r]));

const IMAGE_HINT_RE = /\b(?:screenshot|screen\s*shot|image|diagram|photo|png|jpe?g|webp|svg|gif|optic_nerve_ii)\b/i;
const AUDIO_HINT_RE = /\b(?:voice\s*memo|audio|recording|podcast|mp3|wav|m4a|ogg|opus|flac|cochlear_nerve_viii)\b/i;

/** Routes visual inputs to optic_nerve_II and audio/voice inputs to cochlear_nerve_VIII. */
export function routeSensoryNerve(input: { tags?: readonly string[]; title?: string | null; content?: string | null }): SensoryNerve | null {
  const tagStr = (input.tags ?? []).join(" ").toLowerCase();
  const sample = `${tagStr} ${input.title ?? ""} ${(input.content ?? "").slice(0, 300)}`;
  if (tagStr.includes("artifact:image") || tagStr.includes("media:image") || IMAGE_HINT_RE.test(sample)) {
    return "optic_nerve_II";
  }
  if (tagStr.includes("artifact:audio") || tagStr.includes("media:audio") || tagStr.includes("voice-memo") || AUDIO_HINT_RE.test(sample)) {
    return "cochlear_nerve_VIII";
  }
  return null;
}

/** Deterministic 64-bit `(region, slot_index)` placement across 20 regions and 8 lobes. */
export function assignBrainPlacement(
  engramId: string,
  options?: {
    tags?: readonly string[];
    title?: string | null;
    content?: string | null;
    region?: string;
    slotsPerRegion?: number;
  },
): BrainNodePlacement {
  const slotsPerRegion = Math.max(1, options?.slotsPerRegion ?? 4096);
  const nerve = routeSensoryNerve({ tags: options?.tags, title: options?.title, content: options?.content });
  const digest = createHash("sha256").update(`astral-brain-v2:${engramId}`).digest();
  const hi = digest.readBigUInt64BE(0);
  const lo = digest.readBigUInt64BE(8);

  let def: BrainRegionDef;
  if (options?.region && REGION_BY_ID.has(options.region)) {
    def = REGION_BY_ID.get(options.region)!;
  } else if (nerve === "optic_nerve_II") {
    def = REGION_BY_ID.get("primary_visual_v1")!;
  } else if (nerve === "cochlear_nerve_VIII") {
    def = REGION_BY_ID.get("auditory_cortex")!;
  } else {
    def = BRAIN_REGIONS_20[Number(hi % BigInt(BRAIN_REGIONS_20.length))]!;
  }

  return {
    engram_id: engramId,
    hash64: hi.toString(16).padStart(16, "0"),
    lobe: def.lobe,
    region: def.id,
    slot_index: Number(lo % BigInt(slotsPerRegion)),
    slots_per_region: slotsPerRegion,
    nerve,
  };
}

/** Murray's Law branch radius/flow weight: `base * Math.cbrt(flow)` (guards NaN/Infinity/<=0 -> 0). */
export function computeMurrayWeight(base: number, flow: number): number {
  if (!Number.isFinite(base) || base <= 0 || !Number.isFinite(flow) || flow <= 0) return 0;
  return base * Math.cbrt(flow);
}

/** Deterministic white-matter tract bundle identifier connecting two regions. */
export function computeTractId(sourceRegion: string, targetRegion: string): string {
  const srcLobe = REGION_BY_ID.get(sourceRegion)?.lobe ?? "unknown";
  const dstLobe = REGION_BY_ID.get(targetRegion)?.lobe ?? "unknown";
  const lobes = [srcLobe, dstLobe].sort().join("--");
  const regions = [sourceRegion, targetRegion].sort().join("--");
  return `tract:${lobes}:${regions}`;
}

/** Classifies an open loop timestamp into age buckets: `<1w`, `1-4w`, `1-3m`, `>3m`. */
export function classifyOpenLoopBucket(createdAt: string, nowMs = Date.now()): OpenLoopBucket {
  const ts = Date.parse(createdAt);
  if (Number.isNaN(ts)) return ">3m";
  const ageDays = Math.max(0, (nowMs - ts) / 86_400_000);
  if (ageDays < 7) return "<1w";
  if (ageDays < 28) return "1-4w";
  if (ageDays < 90) return "1-3m";
  return ">3m";
}

export function bucketOpenLoops<T extends { created_at: string }>(
  items: readonly T[],
  nowMs = Date.now(),
): Record<OpenLoopBucket, T[]> {
  const buckets: Record<OpenLoopBucket, T[]> = {
    "<1w": [],
    "1-4w": [],
    "1-3m": [],
    ">3m": [],
  };
  for (const item of items) {
    buckets[classifyOpenLoopBucket(item.created_at, nowMs)].push(item);
  }
  return buckets;
}

/** Computes incident node flow counts for Murray's Law scaling in spine snapshots. */
export function computeNodeFlowMap(
  nodeIds: readonly string[],
  edges: ReadonlyArray<{ source_id: string; target_id: string }>,
): Map<string, number> {
  const flow = new Map<string, number>();
  for (const id of nodeIds) flow.set(id, 1);
  for (const e of edges) {
    flow.set(e.source_id, (flow.get(e.source_id) ?? 0) + 1);
    flow.set(e.target_id, (flow.get(e.target_id) ?? 0) + 1);
  }
  return flow;
}
