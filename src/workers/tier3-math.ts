import {
  deduplicateByJaccard,
  JACCARD_DEDUP_THRESHOLD,
  type DedupItem,
  type DedupResult,
} from "../math/jaccard.js";
import {
  runLouvainClustering,
  writeVirtualTree,
  type CooccurrenceNode,
  type VirtualTree,
  type WeightedUndirectedEdge,
} from "../math/louvain.js";
import {
  enforcePlasticityGuardrails,
  updateHebbianWeight,
  type PlasticEdge,
} from "../math/plasticity.js";

/** Idle-scheduled execution helper (runs on next event loop idle turn without blocking foreground I/O). */
function scheduleIdle<T>(fn: () => T): Promise<T> {
  return new Promise((resolve, reject) => {
    setImmediate(() => {
      try {
        resolve(fn());
      } catch (err) {
        reject(err);
      }
    });
  });
}

/** Tier 3 Math Worker: Idle-scheduled Louvain clustering producing versioned VIRTUAL_TREE.json. */
export class LouvainClusterWorker {
  runSync(
    nodes: readonly CooccurrenceNode[],
    options?: { nowMs?: number; halfLifeDays?: number; extraEdges?: readonly WeightedUndirectedEdge[]; vaultDir?: string | null },
  ): { tree: VirtualTree; written_path: string | null; elapsed_ms: number } {
    const t0 = performance.now();
    const tree = runLouvainClustering(nodes, options);
    const writtenPath = options?.vaultDir ? writeVirtualTree(options.vaultDir, tree) : null;
    return { tree, written_path: writtenPath, elapsed_ms: Number((performance.now() - t0).toFixed(3)) };
  }

  runIdle(
    nodes: readonly CooccurrenceNode[],
    options?: { nowMs?: number; halfLifeDays?: number; extraEdges?: readonly WeightedUndirectedEdge[]; vaultDir?: string | null },
  ): Promise<{ tree: VirtualTree; written_path: string | null; elapsed_ms: number }> {
    return scheduleIdle(() => this.runSync(nodes, options));
  }
}

/** Tier 3 Math Worker: Bounded Hebbian plasticity step + homeostatic pruning & K_max=32 cap. */
export class HebbianPlasticityWorker {
  runSync(
    edges: readonly PlasticEdge[],
    options: { dt: number; rewardByKey?: Map<string, number> },
  ): { kept: PlasticEdge[]; pruned_low_weight: number; pruned_degree_cap: number; elapsed_ms: number } {
    const t0 = performance.now();
    const updated: PlasticEdge[] = edges.map((e) => {
      const key = `${e.source_id}->${e.target_id}`;
      const reward = options.rewardByKey?.get(key) ?? 0;
      const weight = updateHebbianWeight(e.weight, {
        dt: options.dt,
        reward,
        sourceRole: e.source_role,
        targetRole: e.target_role,
        relation: e.relation,
      });
      return { ...e, weight };
    });
    const guarded = enforcePlasticityGuardrails(updated);
    return { ...guarded, elapsed_ms: Number((performance.now() - t0).toFixed(3)) };
  }

  runIdle(
    edges: readonly PlasticEdge[],
    options: { dt: number; rewardByKey?: Map<string, number> },
  ): Promise<{ kept: PlasticEdge[]; pruned_low_weight: number; pruned_degree_cap: number; elapsed_ms: number }> {
    return scheduleIdle(() => this.runSync(edges, options));
  }
}

/** Tier 3 Math Worker: 3-shingle Jaccard deduplication (J >= 0.72). */
export class JaccardDedupWorker {
  runSync<T extends DedupItem>(items: readonly T[], threshold = JACCARD_DEDUP_THRESHOLD): DedupResult<T> & { elapsed_ms: number } {
    const t0 = performance.now();
    const res = deduplicateByJaccard(items, threshold);
    return { ...res, elapsed_ms: Number((performance.now() - t0).toFixed(3)) };
  }

  runIdle<T extends DedupItem>(items: readonly T[], threshold = JACCARD_DEDUP_THRESHOLD): Promise<DedupResult<T> & { elapsed_ms: number }> {
    return scheduleIdle(() => this.runSync(items, threshold));
  }
}
