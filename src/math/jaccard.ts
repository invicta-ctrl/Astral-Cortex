import type { Engram, FolioIntent } from "../types.js";

export const JACCARD_DEDUP_THRESHOLD = 0.72;

export function buildThreeShingles(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  const shingles = new Set<string>();
  if (tokens.length === 0) return shingles;
  if (tokens.length < 3) {
    shingles.add(tokens.join(" "));
    return shingles;
  }
  for (let i = 0; i <= tokens.length - 3; i++) {
    shingles.add(`${tokens[i]} ${tokens[i + 1]} ${tokens[i + 2]}`);
  }
  return shingles;
}

export function jaccardSimilarity(textA: string, textB: string): number {
  const a = buildThreeShingles(textA);
  const b = buildThreeShingles(textB);
  if (a.size === 0 && b.size === 0) return 1.0;
  if (a.size === 0 || b.size === 0) return 0.0;

  let intersection = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const s of small) {
    if (large.has(s)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0.0 : intersection / union;
}

export interface DedupItem {
  id: string;
  text: string;
}

export interface DedupResult<T extends DedupItem> {
  unique: T[];
  duplicates: Array<{ dropped_id: string; kept_id: string; similarity: number }>;
}

/**
 * Deterministic 3-shingle Jaccard deduplication (default threshold J >= 0.72).
 * Preserves first occurrence and records every dropped duplicate with its similarity score.
 */
export function deduplicateByJaccard<T extends DedupItem>(
  items: readonly T[],
  threshold = JACCARD_DEDUP_THRESHOLD,
): DedupResult<T> {
  const unique: T[] = [];
  const uniqueShingles: Array<{ id: string; shingles: Set<string> }> = [];
  const duplicates: Array<{ dropped_id: string; kept_id: string; similarity: number }> = [];

  for (const item of items) {
    const shingles = buildThreeShingles(item.text);
    let matchedId: string | null = null;
    let matchedSim = 0;

    for (const kept of uniqueShingles) {
      let inter = 0;
      const [small, large] = shingles.size <= kept.shingles.size
        ? [shingles, kept.shingles]
        : [kept.shingles, shingles];
      for (const s of small) if (large.has(s)) inter++;
      const union = shingles.size + kept.shingles.size - inter;
      const sim = union === 0 ? 1.0 : inter / union;
      if (sim >= threshold) {
        matchedId = kept.id;
        matchedSim = Number(sim.toFixed(4));
        break;
      }
    }

    if (matchedId) {
      duplicates.push({ dropped_id: item.id, kept_id: matchedId, similarity: matchedSim });
    } else {
      unique.push(item);
      uniqueShingles.push({ id: item.id, shingles });
    }
  }

  return { unique, duplicates };
}

/**
 * Static zero-AI cited `Living-<slug>.md` Folio template renderer.
 * Enforces strict self/ai section airgap, Jaccard deduplication (J >= 0.72), and mandatory [^eng_...] citations.
 */
export function renderStaticLivingFolio(input: {
  slug: string;
  title: string;
  intent: FolioIntent;
  project_slug: string | null;
  engrams: readonly Engram[];
  updated_at?: string;
}): { filename: string; markdown: string; deduplicated_count: number; cited_ids: string[] } {
  const cleanSlug = input.slug.replace(/^fol_/, "").replace(/[^a-z0-9-]+/gi, "-").replace(/^-+|-+$/g, "");
  const updatedAt = input.updated_at ?? new Date().toISOString();

  const usable = input.engrams.filter((e) => !e.redacted && !e.private && typeof e.content === "string" && e.content.trim().length > 0);
  const selfItems = usable
    .filter((e) => e.author_role === "self")
    .map((e) => ({ id: e.engram_id, text: `${e.title}: ${(e.content ?? "").trim().replace(/\s+/g, " ").slice(0, 240)}` }));
  const aiItems = usable
    .filter((e) => e.author_role === "ai")
    .map((e) => ({ id: e.engram_id, text: `${e.title}: ${(e.content ?? "").trim().replace(/\s+/g, " ").slice(0, 240)}` }));

  const selfDedup = deduplicateByJaccard(selfItems);
  const aiDedup = deduplicateByJaccard(aiItems);

  const citedIds: string[] = [];
  const lines: string[] = [
    "---",
    `folio_id: fol_${cleanSlug.toLowerCase()}`,
    "schema_version: 1.0.0",
    `title: "${input.title.replace(/"/g, '\\"')}"`,
    `intent: ${input.intent}`,
    `project_slug: ${input.project_slug ?? "null"}`,
    "status: fresh",
    `updated_at: ${updatedAt}`,
    "generator: deterministic-static-v1",
    "---",
    "",
    `# ${input.title}`,
    "",
  ];

  if (selfDedup.unique.length > 0) {
    lines.push("## Owner Notes <!-- scope:self -->", "");
    for (const item of selfDedup.unique) {
      citedIds.push(item.id);
      lines.push(`- ${item.text} [^${item.id}]`);
    }
    lines.push("");
  }

  if (aiDedup.unique.length > 0) {
    lines.push("## AI Synthesis & Research <!-- scope:ai -->", "");
    for (const item of aiDedup.unique) {
      citedIds.push(item.id);
      lines.push(`- ${item.text} [^${item.id}]`);
    }
    lines.push("");
  }

  if (citedIds.length > 0) {
    lines.push("## Sources", "");
    for (const id of citedIds) {
      lines.push(`[^${id}]: Engram \`${id}\``);
    }
    lines.push("");
  }

  return {
    filename: `Living-${cleanSlug}.md`,
    markdown: lines.join("\n"),
    deduplicated_count: selfDedup.duplicates.length + aiDedup.duplicates.length,
    cited_ids: citedIds,
  };
}
