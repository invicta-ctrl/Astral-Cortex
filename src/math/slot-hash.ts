import { createHash } from "node:crypto";

export const ANATOMICAL_REGIONS = [
  "prefrontal",
  "hippocampus",
  "temporal",
  "parietal",
  "occipital",
  "cerebellum",
  "brainstem",
  "limbic",
] as const;

export type AnatomicalRegion = (typeof ANATOMICAL_REGIONS)[number];

export interface AnatomicalSlot {
  engram_id: string;
  hash64: string;
  region: AnatomicalRegion;
  slot_index: number;
  slots_per_region: number;
}

/**
 * Deterministic 64-bit anatomical slot hash (engram_id -> region + slot_index).
 * Guarantees 3D Brain nodes never jump across sessions or rebuilds.
 */
export function hashAnatomicalSlot(
  engramId: string,
  options?: { region?: AnatomicalRegion; slotsPerRegion?: number },
): AnatomicalSlot {
  const slotsPerRegion = Math.max(1, options?.slotsPerRegion ?? 4096);
  const digest = createHash("sha256").update(`astral-slot-v1:${engramId}`).digest();
  const hi = digest.readBigUInt64BE(0);
  const lo = digest.readBigUInt64BE(8);

  const region = options?.region ?? ANATOMICAL_REGIONS[Number(hi % BigInt(ANATOMICAL_REGIONS.length))];
  const slotIndex = Number(lo % BigInt(slotsPerRegion));

  return {
    engram_id: engramId,
    hash64: hi.toString(16).padStart(16, "0"),
    region,
    slot_index: slotIndex,
    slots_per_region: slotsPerRegion,
  };
}
