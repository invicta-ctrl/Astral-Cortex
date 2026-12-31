import { withoutSecrets } from "../secrets.js";
import { createHash } from "node:crypto";
import type { CortexIndex } from "../index/sqlite.js";
import type { AuthorRole } from "../types.js";
import { appendSyncMeta } from "../workers/tier5-sync.js";
import type { CortexEngine } from "../engine.js";

export type EpistemicOrigin =
  | "origin:own"
  | "origin:own-reused"
  | "origin:ai-drafted-pasted"
  | "origin:human-edited-ai"
  | "origin:external-pasted";

export interface ProvenanceRecord {
  engram_id: string;
  origin: EpistemicOrigin;
  prompt_lineage_id: string | null;
  canonical_origin_id: string | null;
  human_delta: string | null;
  pasted_mixed_override: boolean;
  boost_multiplier: number;
  updated_at: string;
}

export interface ShingleRow {
  shingle_hash: string;
  n: 5 | 7;
}

export interface PriorCandidateMeta {
  engram_id: string;
  author_role: AuthorRole;
  created_at: string;
  content: string;
  origin?: EpistemicOrigin | null;
  canonical_origin_id?: string | null;
  shingle_count_5: number;
  shingle_count_7: number;
}

export interface ProvenanceClassification extends ProvenanceRecord {
  matched_prior_id: string | null;
  synapse_target_id: string | null;
  synapse_relation: "provenance" | null;
}

export interface SyntheticTagReport {
  mode: "dry-run" | "apply";
  matched: number;
  updated: number;
  sample_ids: string[];
}

export interface BackfillProvenanceReport {
  mode: "dry-run" | "apply";
  scanned: number;
  classified: number;
  by_origin: Record<EpistemicOrigin, number>;
  samples: Array<{ engram_id: string; origin: EpistemicOrigin; canonical_origin_id: string | null; has_human_delta: boolean }>;
}

/**
 * The classifier compares whole shingle sets, up to this many of each length. The table that finds which records to
 * compare holds far fewer keys for each, since every key is a row in an index ordered by hash: its own page write on
 * every save. Keys are the smallest hashes, so that two texts that share words tend to share keys.
 */
const MAX_SHINGLES_PER_N = 2000;
const OWN_KEYS = 12;
const keysFor = (role: string, has: number) => (role === "ai" ? Math.min(500, Math.max(64, Math.ceil(has / 16))) : OWN_KEYS);

/**
 * The shingles of a record that are kept to find it by. A new record is looked up with all of its own, so a copy of a
 * whole text always finds it, and a copied passage does so more surely the longer it is.
 */
export function lookupKeys(shingles: { set5: ReadonlySet<string>; set7: ReadonlySet<string> }, role: string): ShingleRow[] {
  return ([[5, shingles.set5], [7, shingles.set7]] as const).flatMap(([n, set]) =>
    [...set].sort().slice(0, keysFor(role, set.size)).map((shingle_hash) => ({ shingle_hash, n })));
}
/** This many records of each author keep one shingle: the first are the ones an origin is sought among. */
export const HOLDERS_PER_SHINGLE = 8;
/** This many records of each author are read and compared: the most shared first, the earliest among equals. */
const CANDIDATES_PER_AUTHOR = 6;

/** Which of the records that share shingles with a new one are worth reading. */
export function closest(found: ReadonlyArray<{ engram_id: string; author_role: string; created_at: string; shared: number }>, before?: string): string[] {
  // A record saved now can be older than ones already held (an imported chat): later ones must not take its candidates' places.
  const earlier = before ? found.filter((f) => !(Date.parse(f.created_at) > Date.parse(before))) : found;
  return ["self", "ai"].flatMap((role) =>
    earlier.filter((f) => f.author_role === role)
      .sort((a, b) => b.shared - a.shared || a.created_at.localeCompare(b.created_at))
      .slice(0, CANDIDATES_PER_AUTHOR)
      .map((f) => f.engram_id));
}
const PASTED_CONTENT_TAG_RE = /<pasted_content(?:\s[^>]*)?>([\s\S]*?)<\/pasted_content>/gi;
const XML_ENVELOPE_TAG_RE = /<(context|document|spec|transcript|instructions|reference|attachment)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi;
const MISSION_HEADER_RE = /^(?:#{1,3}\s*mission:|##\s*\d+\.\s*(?:the outcome|success criteria|objective|requirements|constraints|deliverables|scope)\b)/im;
const NUMBERED_H2_RE = /^##\s+\d+\.\s+\S+/gm;
const FENCED_CODE_RE = /```[\s\S]*?```/g;
const PLACEHOLDER_RE = /\{\{[^}]+\}\}|<[A-Z_]{3,}>/g;
const LIST_OR_CHECK_RE = /^(?:[-*]\s+(?:\[[ xX]\]\s+)?|\d+\.\s+)/gm;

export function normalizeForShingles(text: string): string {
  return text
    .toLowerCase()
    .replace(/[`*_~>#|]/g, " ")
    .replace(/[^a-z0-9'\-\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function tokenizeWords(text: string): string[] {
  const norm = normalizeForShingles(text);
  return norm ? norm.split(" ").filter(Boolean) : [];
}

/** Sixteen hex digits from two multiplicative hashes. Nothing rests on it being secret: it only has to spread well. */
function hashShingle(gram: string): string {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < gram.length; i++) {
    const c = gram.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (b >>> 0).toString(16).padStart(8, "0") + (a >>> 0).toString(16).padStart(8, "0");
}

/** Deterministic 5-gram and 7-gram shingle hashes, at most `MAX_SHINGLES_PER_N` of each. */
export function extractShingles(text: string): { all: ShingleRow[]; set5: Set<string>; set7: Set<string> } {
  const words = tokenizeWords(text);
  const set5 = new Set<string>();
  const set7 = new Set<string>();
  const build = (n: 5 | 7, target: Set<string>) => {
    if (words.length < n) return;
    const hashes = new Set<string>();
    for (let start = 0; start + n <= words.length; start++) hashes.add(hashShingle(words.slice(start, start + n).join(" ")));
    for (const h of hashes.size > MAX_SHINGLES_PER_N ? [...hashes].sort().slice(0, MAX_SHINGLES_PER_N) : hashes) target.add(h);
  };
  build(5, set5);
  build(7, set7);
  const all: ShingleRow[] = [
    ...[...set5].map((shingle_hash) => ({ shingle_hash, n: 5 as const })),
    ...[...set7].map((shingle_hash) => ({ shingle_hash, n: 7 as const })),
  ];
  return { all, set5, set7 };
}

function countOverlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let count = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const h of small) {
    if (large.has(h)) count++;
  }
  return count;
}

function extractHumanDeltaFromAiMatch(candidateText: string, priorAiText: string): string | null {
  const aiNormLines = new Set(
    priorAiText
      .split(/\r?\n/)
      .map((l) => normalizeForShingles(l))
      .filter((l) => l.length >= 6),
  );
  const aiWords = tokenizeWords(priorAiText);
  const ai5 = new Set<string>();
  for (let i = 0; i <= aiWords.length - 5; i++) {
    ai5.add(hashShingle(aiWords.slice(i, i + 5).join(" ")));
  }
  const aiWordSet = new Set(aiWords.filter((w) => w.length >= 4));

  const kept: string[] = [];
  for (const rawLine of candidateText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const norm = normalizeForShingles(trimmed);
    if (!norm || norm.length < 4) continue;
    if (aiNormLines.has(norm)) continue;

    const lineWords = norm.split(" ").filter(Boolean);
    if (lineWords.length >= 5) {
      let coveredGrams = 0;
      const totalGrams = lineWords.length - 4;
      for (let i = 0; i < totalGrams; i++) {
        if (ai5.has(hashShingle(lineWords.slice(i, i + 5).join(" ")))) coveredGrams++;
      }
      if (totalGrams > 0 && coveredGrams / totalGrams >= 0.6) continue;
    } else if (lineWords.length >= 2) {
      const meaningful = lineWords.filter((w) => w.length >= 4);
      if (meaningful.length > 0 && meaningful.every((w) => aiWordSet.has(w))) continue;
    }
    kept.push(trimmed);
  }

  const delta = kept.join("\n").trim();
  const deltaWords = tokenizeWords(delta);
  if (deltaWords.length < 3 && delta.length < 15) return null;
  return delta;
}

export interface ExternalPasteDetection {
  isExternal: boolean;
  humanDelta: string | null;
}

/**
 * Deterministically detects unmatched pasted specs/prompts/code blocks.
 * Deliberately spares long (>500 word) genuine human prose without paste tags or template density.
 */
export function detectExternalPaste(text: string): ExternalPasteDetection {
  const trimmed = text.trim();
  if (!trimmed) return { isExternal: false, humanDelta: null };

  // 1. Explicit <pasted_content> envelope
  if (PASTED_CONTENT_TAG_RE.test(trimmed)) {
    PASTED_CONTENT_TAG_RE.lastIndex = 0;
    const outside = trimmed.replace(PASTED_CONTENT_TAG_RE, "\n").replace(/\n{2,}/g, "\n").trim();
    const delta = tokenizeWords(outside).length >= 2 ? outside : null;
    return { isExternal: true, humanDelta: delta };
  }
  PASTED_CONTENT_TAG_RE.lastIndex = 0;

  // 2. Formal XML envelopes (<context>, <document>, <spec>, etc.)
  const hasXmlEnv = XML_ENVELOPE_TAG_RE.test(trimmed);
  XML_ENVELOPE_TAG_RE.lastIndex = 0;
  if (hasXmlEnv) {
    const outside = trimmed.replace(XML_ENVELOPE_TAG_RE, "\n").replace(/\n{2,}/g, "\n").trim();
    const delta = tokenizeWords(outside).length >= 2 ? outside : null;
    return { isExternal: true, humanDelta: delta };
  }

  // 3. Formal mission/spec headers (# Mission:, ## 1. The Outcome, ## 3. Success Criteria, etc.)
  const missionMatch = MISSION_HEADER_RE.exec(trimmed);
  const numberedH2Count = (trimmed.match(NUMBERED_H2_RE) ?? []).length;
  if (missionMatch || numberedH2Count >= 2) {
    const splitIdx = missionMatch
      ? missionMatch.index
      : (trimmed.search(/^##\s+\d+\.\s+/m));
    const before = splitIdx > 0 ? trimmed.slice(0, splitIdx).trim() : "";
    const delta = tokenizeWords(before).length >= 2 ? before : null;
    return { isExternal: true, humanDelta: delta };
  }

  // 4. Fenced code blocks dominating or combined with formal template density
  const codeBlocks = trimmed.match(FENCED_CODE_RE) ?? [];
  const codeChars = codeBlocks.reduce((acc, b) => acc + b.length, 0);
  const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const listCount = (trimmed.match(LIST_OR_CHECK_RE) ?? []).length;
  const headingCount = lines.filter((l) => /^#{1,4}\s+\S/.test(l.trim())).length;
  const placeholderCount = (trimmed.match(PLACEHOLDER_RE) ?? []).length;
  const words = tokenizeWords(trimmed);

  const codeRatio = trimmed.length > 0 ? codeChars / trimmed.length : 0;
  const isCodeHeavyPaste = codeBlocks.length >= 1 && (codeChars >= 180 || codeRatio >= 0.45);
  const templateScore =
    (headingCount >= 3 ? 2 : headingCount >= 2 ? 1 : 0) +
    (listCount >= 6 ? 2 : listCount >= 4 ? 1 : 0) +
    (placeholderCount >= 2 ? 2 : placeholderCount >= 1 ? 1 : 0) +
    (codeBlocks.length >= 1 ? 1 : 0);
  const isTemplateHeavy = words.length >= 60 && templateScore >= 3;

  if (isCodeHeavyPaste || isTemplateHeavy) {
    const outsideCode = trimmed.replace(FENCED_CODE_RE, "\n").trim();
    let wrapperLines: string[];
    if (isCodeHeavyPaste && !isTemplateHeavy) {
      wrapperLines = outsideCode.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    } else {
      // Keep only prose lines typed BEFORE the first formal heading/list/code block
      const rawLines = trimmed.split(/\r?\n/);
      wrapperLines = [];
      for (const l of rawLines) {
        const t = l.trim();
        if (!t) continue;
        if (/^(?:#{1,4}\s+|```|[-*]\s+\[[ xX]\]|\d+\.\s+)/.test(t)) break;
        wrapperLines.push(t);
      }
    }
    const wrapper = wrapperLines.join("\n").trim();
    const delta = tokenizeWords(wrapper).length >= 2 ? wrapper : null;
    return { isExternal: true, humanDelta: delta };
  }

  return { isExternal: false, humanDelta: null };
}

function parseTimestampMs(ts: string): number {
  const ms = Date.parse(ts);
  return Number.isNaN(ms) ? 0 : ms;
}

/** Strictly earlier by epoch ms (handles timezone offsets like +08:00 vs Z); equal timestamps never match. */
function isChronologicallyEarlier(prior: { created_at: string; engram_id: string }, cand: { created_at: string; engram_id: string }): boolean {
  const tPrior = parseTimestampMs(prior.created_at);
  const tCand = parseTimestampMs(cand.created_at);
  if (tPrior !== 0 || tCand !== 0) {
    return tPrior < tCand;
  }
  return prior.created_at < cand.created_at;
}

/**
 * Deterministic 5-way epistemic origin classification (0 LLM calls).
 * Compares candidate shingles strictly against earlier chronological records,
 * preferring the chronologically earliest matching origin (so Human t0 -> AI echo t1 -> Human reuse t2
 * classifies t2 as origin:own-reused linked to t0, not hijacked by t1).
 */
export function classifyProvenance(
  candidate: { engram_id: string; author_role: AuthorRole; created_at: string; content: string },
  priorMatches: PriorCandidateMeta[],
  nowIso = new Date().toISOString(),
): ProvenanceClassification {
  const { set5, set7 } = extractShingles(candidate.content);
  const candNorm = normalizeForShingles(candidate.content);
  const candWords = candNorm ? candNorm.split(" ").filter(Boolean) : [];

  const earlier = priorMatches
    .filter((p) => p.engram_id !== candidate.engram_id && isChronologicallyEarlier(p, candidate))
    .sort((a, b) => {
      const dt = parseTimestampMs(a.created_at) - parseTimestampMs(b.created_at);
      if (dt !== 0) return dt;
      return a.engram_id.localeCompare(b.engram_id);
    });

  // Evaluate both earliest matching `self` original and best/earliest matching `ai` draft.
  let earliestSelfMatch: { prior: PriorCandidateMeta; canonical: string; ms: number } | null = null;
  let bestAi: { prior: PriorCandidateMeta; matched5: number; matched7: number; candCov: number; priorCov: number; ms: number } | null = null;

  for (const prior of earlier) {
    const pMs = parseTimestampMs(prior.created_at);
    const pSh = extractShingles(prior.content);
    const priorNorm = normalizeForShingles(prior.content);
    const matched5 = countOverlap(set5, pSh.set5);
    const matched7 = countOverlap(set7, pSh.set7);
    const candCov = set5.size > 0 ? matched5 / set5.size : 0;
    const priorCov = pSh.set5.size > 0 ? matched5 / pSh.set5.size : 0;

    if (prior.author_role === "self") {
      if (prior.origin && prior.origin !== "origin:own" && prior.origin !== "origin:own-reused") continue;
      const exactMatch = candWords.length >= 5 && candNorm === priorNorm;
      if (exactMatch || (matched5 >= 4 && candCov >= 0.7 && priorCov >= 0.65)) {
        if (!earliestSelfMatch) {
          earliestSelfMatch = {
            prior,
            canonical: prior.canonical_origin_id ?? prior.engram_id,
            ms: pMs,
          };
        }
      }
    } else if (prior.author_role === "ai") {
      // M-3: Do NOT let short (<8 word) conversational replies trigger substring false positives against long AI turns.
      const exactAi = candWords.length >= 8 && priorNorm.length > 0 && (candNorm === priorNorm || priorNorm.includes(candNorm));
      const strongOverlap = matched5 >= 4 || matched7 >= 2 || exactAi;
      if (!strongOverlap) continue;
      // Allow edited excerpts of huge AI docs when matched5 >= 6 (or >= 4 with coverage).
      const excerptMatch = matched5 >= 6 || matched7 >= 4;
      if (!exactAi && !excerptMatch && candCov < 0.25 && priorCov < 0.45) continue;

      if (!bestAi || matched5 > bestAi.matched5 || (matched5 === bestAi.matched5 && (pMs < bestAi.ms || priorCov > bestAi.priorCov))) {
        bestAi = { prior, matched5, matched7, candCov, priorCov, ms: pMs };
      }
    }
  }

  // Chronologically earliest origin wins: if Human t0 <= AI t1, classify as origin:own-reused linked to t0.
  if (earliestSelfMatch && (!bestAi || earliestSelfMatch.ms <= bestAi.ms)) {
    return {
      engram_id: candidate.engram_id,
      origin: "origin:own-reused",
      prompt_lineage_id: earliestSelfMatch.canonical,
      canonical_origin_id: earliestSelfMatch.canonical,
      human_delta: null,
      pasted_mixed_override: false,
      boost_multiplier: 1.0,
      updated_at: nowIso,
      matched_prior_id: earliestSelfMatch.prior.engram_id,
      synapse_target_id: earliestSelfMatch.canonical,
      synapse_relation: "provenance",
    };
  }

  if (bestAi) {
    const humanDelta = extractHumanDeltaFromAiMatch(candidate.content, bestAi.prior.content);
    const deltaWordCount = humanDelta ? tokenizeWords(humanDelta).length : 0;
    const isHybrid =
      bestAi.candCov < 0.92 &&
      humanDelta !== null &&
      (deltaWordCount >= 3 || humanDelta.length >= 15);

    if (isHybrid) {
      return {
        engram_id: candidate.engram_id,
        origin: "origin:human-edited-ai",
        prompt_lineage_id: bestAi.prior.engram_id,
        canonical_origin_id: bestAi.prior.engram_id,
        human_delta: humanDelta,
        pasted_mixed_override: true,
        boost_multiplier: 1.0,
        updated_at: nowIso,
        matched_prior_id: bestAi.prior.engram_id,
        synapse_target_id: bestAi.prior.engram_id,
        synapse_relation: "provenance",
      };
    }

    return {
      engram_id: candidate.engram_id,
      origin: "origin:ai-drafted-pasted",
      prompt_lineage_id: bestAi.prior.engram_id,
      canonical_origin_id: bestAi.prior.engram_id,
      human_delta: null,
      pasted_mixed_override: true,
      boost_multiplier: 0.9,
      updated_at: nowIso,
      matched_prior_id: bestAi.prior.engram_id,
      synapse_target_id: bestAi.prior.engram_id,
      synapse_relation: "provenance",
    };
  }

  // Fallback if self match exists
  if (earliestSelfMatch) {
    return {
      engram_id: candidate.engram_id,
      origin: "origin:own-reused",
      prompt_lineage_id: earliestSelfMatch.canonical,
      canonical_origin_id: earliestSelfMatch.canonical,
      human_delta: null,
      pasted_mixed_override: false,
      boost_multiplier: 1.0,
      updated_at: nowIso,
      matched_prior_id: earliestSelfMatch.prior.engram_id,
      synapse_target_id: earliestSelfMatch.canonical,
      synapse_relation: "provenance",
    };
  }

  // 3. Check external pasted template/spec/code block
  const ext = detectExternalPaste(candidate.content);
  if (ext.isExternal) {
    return {
      engram_id: candidate.engram_id,
      origin: "origin:external-pasted",
      prompt_lineage_id: null,
      canonical_origin_id: null,
      human_delta: ext.humanDelta,
      pasted_mixed_override: true,
      boost_multiplier: 0.9,
      updated_at: nowIso,
      matched_prior_id: null,
      synapse_target_id: null,
      synapse_relation: null,
    };
  }

  // 4. Genuine human note/instruction (retains 1.3x boost even when >500 words!)
  return {
    engram_id: candidate.engram_id,
    origin: "origin:own",
    prompt_lineage_id: candidate.engram_id,
    canonical_origin_id: candidate.engram_id,
    human_delta: null,
    pasted_mixed_override: false,
    boost_multiplier: 1.3,
    updated_at: nowIso,
    matched_prior_id: null,
    synapse_target_id: null,
    synapse_relation: null,
  };
}

/**
 * Scans SQLite for proven synthetic router smoke-test rows.
 * --dry-run (default) makes zero writes. --apply tags SQLite + sync-meta.ndjson without mutating engrams_*.ndjson.
 */
export function tagSyntheticEngrams(
  engine: CortexEngine,
  options?: { apply?: boolean },
): SyntheticTagReport {
  const apply = options?.apply === true;
  const rows = engine.index.listSyntheticCandidateEngrams();
  const sampleIds = rows.slice(0, 20).map((r) => r.engram_id);
  let updated = 0;

  if (apply) {
    const targetTags = ["synthetic:test", "layer:ai-ops"];
    const nowIso = new Date().toISOString();
    for (const row of rows) {
      const before = new Set(row.tags.map((t) => t.toLowerCase()));
      const added = targetTags.filter((t) => !before.has(t));
      if (added.length === 0) continue;
      engine.index.mergeEngramTags(row.engram_id, added);
      if (!row.private && !row.redacted) {
        appendSyncMeta(
          engine.config,
          { type: "tags", engram_id: row.engram_id, tags: added, at: nowIso },
          engine.ledger,
        );
      }
      updated++;
    }
  }

  return {
    mode: apply ? "apply" : "dry-run",
    matched: rows.length,
    updated,
    sample_ids: sampleIds,
  };
}

/**
 * Chronologically indexes shingles and classifies epistemic provenance across all non-private, non-redacted Engrams.
 * Zero mutations to any `engrams_*.ndjson` ledger file.
 */
export function backfillProvenance(
  engine: CortexEngine,
  options?: { apply?: boolean },
): BackfillProvenanceReport {
  const apply = options?.apply === true;
  const rows = withoutSecrets(engine.index.listAllPublicEngramsChronological());
  const byOrigin: Record<EpistemicOrigin, number> = {
    "origin:own": 0,
    "origin:own-reused": 0,
    "origin:ai-drafted-pasted": 0,
    "origin:human-edited-ai": 0,
    "origin:external-pasted": 0,
  };
  const samples: BackfillProvenanceReport["samples"] = [];
  const inMemIndex = new Map<string, PriorCandidateMeta>();
  const shingleToIds = new Map<string, string[]>();
  const holders = new Map<string, number>();
  const exactNormToIds = new Map<string, string[]>();
  const nowIso = new Date().toISOString();
  let classified = 0;

  if (apply) {
    engine.index.clearProvenanceTables();
  }

  for (const row of rows) {
    const content = row.content ?? "";
    const sh = extractShingles(content);
    const norm = normalizeForShingles(content);

    let record: ProvenanceClassification | null = null;
    if (row.author_role === "self") {
      // Collect candidate prior IDs sharing shingles or exact normalized text
      const shared = new Map<string, number>();
      for (const s of sh.all) {
        for (const id of shingleToIds.get(s.shingle_hash) ?? []) shared.set(id, (shared.get(id) ?? 0) + 1);
      }
      const candidateIds = new Set<string>(closest([...shared].flatMap(([id, count]) => {
        const p = inMemIndex.get(id);
        if (!p || (p.author_role === "self" && p.origin && p.origin !== "origin:own" && p.origin !== "origin:own-reused")) return [];
        return [{ engram_id: id, author_role: p.author_role, created_at: p.created_at, shared: count }];
      })));
      if (norm && exactNormToIds.has(norm)) {
        for (const id of exactNormToIds.get(norm)!.slice(0, CANDIDATES_PER_AUTHOR)) candidateIds.add(id);
      }

      const priors: PriorCandidateMeta[] = [];
      for (const id of candidateIds) {
        const p = inMemIndex.get(id);
        if (p) priors.push(p);
      }

      record = classifyProvenance(
        { engram_id: row.engram_id, author_role: row.author_role, created_at: row.created_at, content },
        priors,
        nowIso,
      );
      byOrigin[record.origin]++;
      classified++;
      if (samples.length < 25) {
        samples.push({
          engram_id: row.engram_id,
          origin: record.origin,
          canonical_origin_id: record.canonical_origin_id,
          has_human_delta: Boolean(record.human_delta),
        });
      }

      if (apply) {
        engine.index.upsertProvenance(record);
        const existingTags = new Set(row.tags.map((t) => t.toLowerCase()));
        if (!existingTags.has(record.origin)) {
          engine.index.mergeEngramTags(row.engram_id, [record.origin]);
          appendSyncMeta(
            engine.config,
            { type: "tags", engram_id: row.engram_id, tags: [record.origin], at: nowIso },
            engine.ledger,
          );
        }
        if (record.synapse_target_id && record.synapse_relation) {
          const targetId = record.synapse_target_id;
          const rel = record.synapse_relation;
          const existsAlready = engine.index
            .getWrittenNeighbors(row.engram_id, rel)
            .some(
              (e) =>
                e.source_id === row.engram_id &&
                e.target_id === targetId &&
                e.relation === rel,
            );
          if (!existsAlready) {
            engine.index.upsertSynapse(row.engram_id, targetId, rel, 1.0);
            appendSyncMeta(
              engine.config,
              {
                type: "synapse",
                source_id: row.engram_id,
                target_id: targetId,
                relation: rel,
                weight: 1.0,
                at: nowIso,
              },
              engine.ledger,
            );
          }
        }
      }
    }

    // Store shingles for chronological matching against subsequent records
    const compared = row.author_role === "self" || row.author_role === "ai";
    if (apply && compared && sh.all.length > 0) {
      engine.index.insertEngramShingles(row.engram_id, row.author_role, row.created_at, lookupKeys(sh, row.author_role));
    }
    inMemIndex.set(row.engram_id, {
      engram_id: row.engram_id,
      author_role: row.author_role,
      created_at: row.created_at,
      content,
      origin: record?.origin ?? null,
      canonical_origin_id: record?.canonical_origin_id ?? null,
      shingle_count_5: sh.set5.size,
      shingle_count_7: sh.set7.size,
    });
    for (const s of compared ? lookupKeys(sh, row.author_role) : []) {
      const key = `${row.author_role}:${s.shingle_hash}`;
      const held = holders.get(key) ?? 0;
      if (held >= HOLDERS_PER_SHINGLE) continue;
      holders.set(key, held + 1);
      let arr = shingleToIds.get(s.shingle_hash);
      if (!arr) {
        arr = [];
        shingleToIds.set(s.shingle_hash, arr);
      }
      arr.push(row.engram_id);
    }
    if (norm && tokenizeWords(content).length >= 4) {
      let arr = exactNormToIds.get(norm);
      if (!arr) {
        arr = [];
        exactNormToIds.set(norm, arr);
      }
      arr.push(row.engram_id);
    }
  }

  return {
    mode: apply ? "apply" : "dry-run",
    scanned: rows.length,
    classified,
    by_origin: byOrigin,
    samples,
  };
}

export function classifyAndStoreSingleProvenance(
  index: CortexIndex,
  engram: { engram_id: string; author_role: AuthorRole; created_at: string; content: string | null },
): ProvenanceClassification | null {
  // Only the owner's and AI records are ever compared with: the words of others and of tools are kept by nobody.
  if (!engram.content || (engram.author_role !== "self" && engram.author_role !== "ai")) return null;
  const sh = extractShingles(engram.content);
  let result: ProvenanceClassification | null = null;
  if (engram.author_role === "self") {
    const candidateIds = index.findPriorEngramIdsByShingles(
      sh.all.map((s) => s.shingle_hash),
      engram.created_at,
      engram.engram_id,
    );
    const priors = index.loadPriorCandidateMeta(candidateIds);
    result = classifyProvenance(
      { engram_id: engram.engram_id, author_role: engram.author_role, created_at: engram.created_at, content: engram.content },
      priors,
    );
    index.upsertProvenance(result);
    if (result.synapse_target_id && result.synapse_relation) {
      index.upsertSynapse(engram.engram_id, result.synapse_target_id, result.synapse_relation, 1.0);
    }
  }
  if (sh.all.length > 0) {
    index.insertEngramShingles(engram.engram_id, engram.author_role, engram.created_at, lookupKeys(sh, engram.author_role));
  }
  return result;
}
