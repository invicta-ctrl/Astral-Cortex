import type { AuthorRole } from "../types.js";

export const AUTHORSHIP_BOOST: Readonly<Record<AuthorRole, number>> = {
  self: 1.30,
  other: 1.00,
  ai: 0.85,
};

const STOPWORDS = new Set([
  "the", "and", "for", "that", "this", "with", "from", "have", "are", "was", "were",
  "been", "being", "will", "would", "could", "should", "shall", "may", "might", "must",
  "can", "not", "but", "what", "when", "where", "which", "who", "whom", "how", "why",
  "all", "any", "both", "each", "few", "more", "most", "other", "some", "such", "only",
  "own", "same", "than", "too", "very", "just", "into", "over", "after", "before",
  "between", "under", "again", "further", "then", "once", "here", "there", "about",
  "above", "below", "through", "during", "out", "off", "down", "also", "its", "their",
  "they", "them", "these", "those", "you", "your", "our", "his", "her", "she", "him",
  "use", "used", "using", "make", "made", "like", "does", "did", "done", "has", "had",
]);

export interface TfIdfDocument {
  id: string;
  text: string;
  author_role: AuthorRole;
}

export interface WeightedTag {
  tag: string;
  score: number;
}

export function tokenizeText(text: string): string[] {
  const matches = text.toLowerCase().match(/[a-z0-9][a-z0-9_-]{2,}/g);
  if (!matches) return [];
  const out: string[] = [];
  for (const raw of matches) {
    const clean = raw.replace(/^[_-]+|[_-]+$/g, "");
    if (clean.length < 3 || /^\d+$/.test(clean) || STOPWORDS.has(clean)) continue;
    out.push(clean);
  }
  return out;
}

/**
 * Deterministic TF-IDF tagger with authorship boost:
 *   beta_self = 1.30, beta_other = 1.00, beta_ai = 0.85
 * Extracts top-k (default k = 6) weighted tags per document.
 */
export function extractTfIdfTags(
  corpus: readonly TfIdfDocument[],
  k = 6,
): Map<string, WeightedTag[]> {
  const n = corpus.length;
  const docTokens = new Map<string, string[]>();
  const df = new Map<string, number>();

  for (const doc of corpus) {
    const tokens = tokenizeText(doc.text);
    docTokens.set(doc.id, tokens);
    const seen = new Set(tokens);
    for (const term of seen) {
      df.set(term, (df.get(term) ?? 0) + 1);
    }
  }

  const results = new Map<string, WeightedTag[]>();
  for (const doc of corpus) {
    const tokens = docTokens.get(doc.id) ?? [];
    if (tokens.length === 0) {
      results.set(doc.id, []);
      continue;
    }

    const tf = new Map<string, number>();
    for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);

    const beta = AUTHORSHIP_BOOST[doc.author_role] ?? 1.0;
    const scored: WeightedTag[] = [];
    for (const [term, count] of tf.entries()) {
      const termFreq = count / tokens.length;
      // Smoothed IDF so single-document corpora still produce strictly positive deterministic scores
      const idf = Math.log((n + 1) / ((df.get(term) ?? 0) + 1)) + 1;
      const score = Number((termFreq * idf * beta).toFixed(6));
      scored.push({ tag: term, score });
    }

    scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.tag.localeCompare(b.tag)));
    results.set(doc.id, scored.slice(0, Math.max(0, k)));
  }

  return results;
}

/** Convenience wrapper for extracting top-k tags for a single document against an optional background corpus. */
export function tagSingleDocument(
  doc: TfIdfDocument,
  background: readonly TfIdfDocument[] = [],
  k = 6,
): WeightedTag[] {
  const all = background.some((d) => d.id === doc.id) ? background : [...background, doc];
  return extractTfIdfTags(all, k).get(doc.id) ?? [];
}
