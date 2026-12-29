import type { AuthorRole, SynapseRelation } from "../types.js";

/**
 * Bounded Hebbian plasticity with homeostatic decay:
 *   w_ij(t+1) = clip_[0,1]( w_ij(t) * exp(-mu * dt) + eta * r * (1 - w_ij(t)) * phi_layer(i, j) )
 *
 * Guardrails:
 * - mu = 0.005 (homeostatic decay rate per unit dt)
 * - eta = 0.15 (learning rate)
 * - cross-layer cap w_max = 0.65 (human <-> ai links)
 * - hard degree cap K_max = 32 inferred edges per node
 * - automatic pruning below w_min = 0.08
 * - authored [[wikilinks]] (relation === "authored") are strictly exempt
 * - never mutates Engram text
 */
export const PLASTICITY_PARAMS = {
  mu: 0.005,
  eta: 0.15,
  crossLayerCap: 0.65,
  maxInferredDegree: 32,
  pruneThreshold: 0.08,
} as const;

export interface PlasticEdge {
  source_id: string;
  target_id: string;
  relation: SynapseRelation;
  weight: number;
  source_role: AuthorRole;
  target_role: AuthorRole;
}

/** Layer coupling factor phi_layer(i, j): 1.0 within same layer, 0.65 across human/AI boundary. */
export function layerCoupling(roleA: AuthorRole, roleB: AuthorRole): number {
  const isHumanA = roleA === "self";
  const isHumanB = roleB === "self";
  return isHumanA === isHumanB ? 1.0 : PLASTICITY_PARAMS.crossLayerCap;
}

export function isCrossLayer(roleA: AuthorRole, roleB: AuthorRole): boolean {
  return (roleA === "self") !== (roleB === "self");
}

function clip01(v: number): number {
  if (v < 0) return 0;
  if (v > 1) return 1;
  return v;
}

/**
 * Computes a single bounded Hebbian plasticity update step.
 * Authored links ([[wikilinks]]) are returned unchanged.
 */
export function updateHebbianWeight(
  currentWeight: number,
  options: {
    dt: number;
    reward: number;
    sourceRole: AuthorRole;
    targetRole: AuthorRole;
    relation: SynapseRelation;
  },
): number {
  if (options.relation === "authored") {
    return currentWeight;
  }

  const w = clip01(currentWeight);
  const dt = Math.max(0, options.dt);
  const r = Math.max(0, options.reward);
  const phi = layerCoupling(options.sourceRole, options.targetRole);

  const decayed = w * Math.exp(-PLASTICITY_PARAMS.mu * dt);
  const reinforced = decayed + PLASTICITY_PARAMS.eta * r * (1 - w) * phi;
  const clipped = clip01(reinforced);
  const cap = isCrossLayer(options.sourceRole, options.targetRole)
    ? PLASTICITY_PARAMS.crossLayerCap
    : 1.0;

  return Number(Math.min(clipped, cap).toFixed(6));
}

/**
 * Applies homeostatic pruning (w < 0.08) and hard degree cap (K_max = 32 inferred edges per node).
 * Authored edges (relation === "authored") are strictly exempt from pruning and degree capping.
 */
export function enforcePlasticityGuardrails(edges: readonly PlasticEdge[]): {
  kept: PlasticEdge[];
  pruned_low_weight: number;
  pruned_degree_cap: number;
} {
  const authored: PlasticEdge[] = [];
  const inferredCandidates: PlasticEdge[] = [];
  let prunedLowWeight = 0;

  for (const edge of edges) {
    if (edge.relation === "authored") {
      authored.push(edge);
      continue;
    }

    const cap = isCrossLayer(edge.source_role, edge.target_role)
      ? PLASTICITY_PARAMS.crossLayerCap
      : 1.0;
    const clampedWeight = Math.min(clip01(edge.weight), cap);

    if (clampedWeight < PLASTICITY_PARAMS.pruneThreshold) {
      prunedLowWeight++;
      continue;
    }
    inferredCandidates.push({ ...edge, weight: Number(clampedWeight.toFixed(6)) });
  }

  // Enforce hard degree cap K_max = 32 inferred edges per source node (keep highest-weight edges)
  const bySource = new Map<string, PlasticEdge[]>();
  for (const e of inferredCandidates) {
    const list = bySource.get(e.source_id) ?? [];
    list.push(e);
    bySource.set(e.source_id, list);
  }

  const keptInferred: PlasticEdge[] = [];
  let prunedDegreeCap = 0;

  for (const list of bySource.values()) {
    list.sort((a, b) => (b.weight !== a.weight ? b.weight - a.weight : a.target_id.localeCompare(b.target_id)));
    if (list.length > PLASTICITY_PARAMS.maxInferredDegree) {
      prunedDegreeCap += list.length - PLASTICITY_PARAMS.maxInferredDegree;
      keptInferred.push(...list.slice(0, PLASTICITY_PARAMS.maxInferredDegree));
    } else {
      keptInferred.push(...list);
    }
  }

  return {
    kept: [...authored, ...keptInferred],
    pruned_low_weight: prunedLowWeight,
    pruned_degree_cap: prunedDegreeCap,
  };
}
