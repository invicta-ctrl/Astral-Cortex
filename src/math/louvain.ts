import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const DEFAULT_HALF_LIFE_DAYS = 90;
const MS_PER_DAY = 86_400_000;

function isMetadataTag(tag: string): boolean {
  return (
    tag.startsWith("layer:") ||
    tag.startsWith("src:") ||
    tag.startsWith("source:") ||
    tag.startsWith("sess:") ||
    tag.startsWith("session:") ||
    tag.startsWith("account:")
  );
}

export interface CooccurrenceNode {
  id: string;
  tags: string[];
  created_at: string;
  title?: string;
}

export interface WeightedUndirectedEdge {
  a: string;
  b: string;
  weight: number;
}

export interface VirtualCluster {
  cluster_id: string;
  label: string;
  top_tags: string[];
  node_ids: string[];
  size: number;
}

export interface VirtualTree {
  schema_version: "1.0.0";
  generated_at: string;
  algorithm: "louvain-modularity";
  half_life_days: number;
  modularity: number;
  clusters: VirtualCluster[];
  node_cluster: Record<string, string>;
}

/** Exponential time decay with half-life T_{1/2} = 90 days. */
export function timeDecayWeight(ageDays: number, halfLifeDays = DEFAULT_HALF_LIFE_DAYS): number {
  if (ageDays <= 0) return 1.0;
  const lambda = Math.LN2 / Math.max(1e-6, halfLifeDays);
  return Math.exp(-lambda * ageDays);
}

/**
 * Builds a time-decayed tag/synapse co-occurrence adjacency graph across nodes.
 * Edges are weighted by shared tag overlap multiplied by exponential recency decay (T_{1/2} = 90d).
 */
export function buildTimeDecayedCooccurrence(
  nodes: readonly CooccurrenceNode[],
  options?: { nowMs?: number; halfLifeDays?: number; extraEdges?: readonly WeightedUndirectedEdge[] },
): WeightedUndirectedEdge[] {
  const nowMs = options?.nowMs ?? Date.now();
  const halfLifeDays = options?.halfLifeDays ?? DEFAULT_HALF_LIFE_DAYS;
  const pairWeights = new Map<string, number>();

  const addWeight = (u: string, v: string, w: number) => {
    if (u === v || w <= 0) return;
    const [a, b] = u < v ? [u, v] : [v, u];
    const key = `${a}\0${b}`;
    pairWeights.set(key, (pairWeights.get(key) ?? 0) + w);
  };

  // Tag co-occurrence inverted index
  const byTag = new Map<string, Array<{ id: string; decay: number }>>();
  for (const node of nodes) {
    const ts = Date.parse(node.created_at);
    const ageDays = Number.isFinite(ts) ? Math.max(0, (nowMs - ts) / MS_PER_DAY) : 0;
    const decay = timeDecayWeight(ageDays, halfLifeDays);
    for (const rawTag of new Set(node.tags.map((t) => t.toLowerCase().trim()).filter(Boolean))) {
      if (isMetadataTag(rawTag)) continue;
      const list = byTag.get(rawTag) ?? [];
      list.push({ id: node.id, decay });
      byTag.set(rawTag, list);
    }
  }

  for (const members of byTag.values()) {
    if (members.length < 2) continue;
    const idfFactor = 1 / Math.log2(members.length + 1);
    for (let i = 0; i < members.length; i++) {
      for (let j = i + 1; j < members.length; j++) {
        const w = Math.sqrt(members[i].decay * members[j].decay) * idfFactor;
        addWeight(members[i].id, members[j].id, w);
      }
    }
  }

  if (options?.extraEdges) {
    for (const e of options.extraEdges) addWeight(e.a, e.b, e.weight);
  }

  const edges: WeightedUndirectedEdge[] = [];
  for (const [key, weight] of pairWeights.entries()) {
    const [a, b] = key.split("\0");
    edges.push({ a, b, weight: Number(weight.toFixed(6)) });
  }
  edges.sort((x, y) => (x.a !== y.a ? x.a.localeCompare(y.a) : x.b.localeCompare(y.b)));
  return edges;
}

/**
 * Deterministic Louvain modularity clustering generating versioned VIRTUAL_TREE.json
 * without moving or touching any physical Markdown files.
 */
export function runLouvainClustering(
  nodes: readonly CooccurrenceNode[],
  options?: { nowMs?: number; halfLifeDays?: number; extraEdges?: readonly WeightedUndirectedEdge[]; maxIterations?: number },
): VirtualTree {
  const halfLifeDays = options?.halfLifeDays ?? DEFAULT_HALF_LIFE_DAYS;
  const edges = buildTimeDecayedCooccurrence(nodes, options);
  const sortedNodes = [...nodes].sort((a, b) => a.id.localeCompare(b.id));
  const nodeIds = sortedNodes.map((n) => n.id);
  const nodeMap = new Map(sortedNodes.map((n) => [n.id, n]));

  const adj = new Map<string, Map<string, number>>();
  const degree = new Map<string, number>();
  for (const id of nodeIds) {
    adj.set(id, new Map());
    degree.set(id, 0);
  }

  let totalWeight = 0; // m = sum of edge weights
  for (const e of edges) {
    if (!adj.has(e.a) || !adj.has(e.b)) continue;
    adj.get(e.a)!.set(e.b, e.weight);
    adj.get(e.b)!.set(e.a, e.weight);
    degree.set(e.a, (degree.get(e.a) ?? 0) + e.weight);
    degree.set(e.b, (degree.get(e.b) ?? 0) + e.weight);
    totalWeight += e.weight;
  }

  const community = new Map<string, string>();
  const commTotalDeg = new Map<string, number>();
  for (const id of nodeIds) {
    community.set(id, id);
    commTotalDeg.set(id, degree.get(id) ?? 0);
  }

  const twoM = 2 * totalWeight;
  const maxIter = options?.maxIterations ?? 20;

  if (twoM > 0) {
    for (let iter = 0; iter < maxIter; iter++) {
      let moved = false;
      for (const u of nodeIds) {
        const ki = degree.get(u) ?? 0;
        if (ki === 0) continue;
        const origComm = community.get(u)!;
        const neighbors = adj.get(u)!;

        // Compute weight from u to each neighboring community
        const commWeights = new Map<string, number>();
        for (const [v, w] of neighbors.entries()) {
          const cv = community.get(v)!;
          commWeights.set(cv, (commWeights.get(cv) ?? 0) + w);
        }

        // Remove u from origComm temporarily
        commTotalDeg.set(origComm, (commTotalDeg.get(origComm) ?? 0) - ki);

        let bestComm = origComm;
        let bestGain = (commWeights.get(origComm) ?? 0) - ((commTotalDeg.get(origComm) ?? 0) * ki) / twoM;

        const candidateComms = [...commWeights.keys()].sort();
        for (const cand of candidateComms) {
          const kiIn = commWeights.get(cand) ?? 0;
          const sigmaTot = commTotalDeg.get(cand) ?? 0;
          const gain = kiIn - (sigmaTot * ki) / twoM;
          if (gain > bestGain + 1e-12) {
            bestGain = gain;
            bestComm = cand;
          }
        }

        community.set(u, bestComm);
        commTotalDeg.set(bestComm, (commTotalDeg.get(bestComm) ?? 0) + ki);
        if (bestComm !== origComm) moved = true;
      }
      if (!moved) break;
    }
  }

  // Compute modularity Q
  let q = 0;
  if (twoM > 0) {
    for (const u of nodeIds) {
      const cu = community.get(u)!;
      const ku = degree.get(u) ?? 0;
      const neighbors = adj.get(u)!;
      for (const [v, w] of neighbors.entries()) {
        if (community.get(v) === cu) {
          q += w - (ku * (degree.get(v) ?? 0)) / twoM;
        }
      }
    }
    q /= twoM;
  }

  // Group into deterministic VirtualClusters
  const groups = new Map<string, string[]>();
  for (const id of nodeIds) {
    const c = community.get(id)!;
    const arr = groups.get(c) ?? [];
    arr.push(id);
    groups.set(c, arr);
  }

  const sortedGroups = [...groups.values()].sort((a, b) =>
    b.length !== a.length ? b.length - a.length : a[0].localeCompare(b[0]),
  );

  const clusters: VirtualCluster[] = [];
  const nodeCluster: Record<string, string> = {};

  sortedGroups.forEach((memberIds, idx) => {
    const tagCounts = new Map<string, number>();
    for (const id of memberIds) {
      const n = nodeMap.get(id);
      if (!n) continue;
      for (const t of n.tags) {
        const clean = t.toLowerCase().trim();
        if (!clean || isMetadataTag(clean)) continue;
        tagCounts.set(clean, (tagCounts.get(clean) ?? 0) + 1);
      }
    }
    const topTags = [...tagCounts.entries()]
      .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])))
      .slice(0, 5)
      .map(([t]) => t);

    const clusterId = `vcluster_${String(idx + 1).padStart(3, "0")}`;
    const label = topTags.length > 0 ? topTags.slice(0, 2).join(" / ") : `cluster-${idx + 1}`;
    clusters.push({
      cluster_id: clusterId,
      label,
      top_tags: topTags,
      node_ids: memberIds,
      size: memberIds.length,
    });
    for (const id of memberIds) nodeCluster[id] = clusterId;
  });

  return {
    schema_version: "1.0.0",
    generated_at: new Date(options?.nowMs ?? Date.now()).toISOString(),
    algorithm: "louvain-modularity",
    half_life_days: halfLifeDays,
    modularity: Number(q.toFixed(6)),
    clusters,
    node_cluster: nodeCluster,
  };
}

/** Atomically writes `_astral/context/VIRTUAL_TREE.json` inside the given vault root. */
export function writeVirtualTree(vaultDir: string, tree: VirtualTree): string {
  const dest = join(vaultDir, "_astral", "context", "VIRTUAL_TREE.json");
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(tree, null, 2) + "\n", "utf8");
    renameSync(tmp, dest);
  } finally {
    rmSync(tmp, { force: true });
  }
  return dest;
}
