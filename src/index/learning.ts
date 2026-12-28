// What the index learns by counting: which records are about the same thing, and which are used together.
// No model and no network. Nothing runs in the background, and nothing is written when a record is saved.
import type { DatabaseSync } from "node:sqlite";
import { findTopics, tellingWords } from "./topics.js";

const DAY_MS = 86_400_000;
/** A pair opened together moves this much of the way to 1. */
const STEP = 0.15;
/** What is left of a bond after a day without use: half in about five weeks. */
const KEPT_PER_DAY = 0.98;
/** Below this a bond is forgotten. */
const FORGOTTEN = 0.05;
/** Bonds kept for one record, the strongest first, so the table cannot outgrow the records. */
const MAX_BONDS = 12;
/** Shown from here on: two uses close together. One visit is chance. */
const SHOWN = 0.25;

const MAX_WORDS_READ = 60;
const TELLING = 12;
/** A word on more records than this says too little about any one of them, and would be slow to follow. */
const TOO_COMMON = 200;
const MIN_ALIKE = 0.25;

export interface Learned {
  engram_id: string;
  weight: number;
  /** The words two records share. Empty for a pair that was used together. */
  words: string[];
}

export function initLearning(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS bonds (
      a TEXT NOT NULL,
      b TEXT NOT NULL,
      weight REAL NOT NULL,
      used_at INTEGER NOT NULL,
      PRIMARY KEY (a, b)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_bonds_b ON bonds(b);
  `);
}

/** Fading is worked out when a bond is read, so no job has to touch every row each day. */
const faded = (weight: number, usedAt: number, now: number) => weight * KEPT_PER_DAY ** (Math.max(0, now - usedAt) / DAY_MS);

interface Bond { a: string; b: string; weight: number; used_at: number }

function bondsOf(db: DatabaseSync, id: string, now: number): Array<Bond & { left: number }> {
  const rows = db.prepare("SELECT a, b, weight, used_at FROM bonds WHERE a = ?1 UNION ALL SELECT a, b, weight, used_at FROM bonds WHERE b = ?1").all(id) as unknown as Bond[];
  return rows.map((r) => ({ ...r, left: faded(r.weight, r.used_at, now) })).sort((x, y) => y.left - x.left || y.used_at - x.used_at);
}

/** Two records were used together: what fires together wires together, with a ceiling and forgetting. */
export function strengthen(db: DatabaseSync, one: string, other: string, now = Date.now()): void {
  if (one === other) return;
  const [a, b] = [one, other].sort() as [string, string];
  const old = db.prepare("SELECT weight, used_at FROM bonds WHERE a = ? AND b = ?").get(a, b) as unknown as Bond | undefined;
  const left = old ? faded(old.weight, old.used_at, now) : 0;
  db.prepare("INSERT OR REPLACE INTO bonds (a, b, weight, used_at) VALUES (?, ?, ?, ?)").run(a, b, left + STEP * (1 - left), now);
  const drop = db.prepare("DELETE FROM bonds WHERE a = ? AND b = ?");
  for (const id of [a, b]) {
    // The pair just used stays whatever its rank, or a new one could never grow past twelve strong ones.
    const others = bondsOf(db, id, now).filter((bond) => bond.a !== a || bond.b !== b);
    others.forEach((bond, rank) => { if (rank >= MAX_BONDS - 1 || bond.left < FORGOTTEN) drop.run(bond.a, bond.b); });
  }
}

/** The records most used together with this one. */
export function usedWith(db: DatabaseSync, id: string, limit: number, now = Date.now()): Learned[] {
  const open = db.prepare("SELECT 1 FROM engrams WHERE engram_id = ? AND private = 0 AND redacted = 0");
  return bondsOf(db, id, now)
    .filter((bond) => bond.left >= SHOWN)
    .map((bond) => ({ engram_id: bond.a === id ? bond.b : bond.a, weight: round(bond.left), words: [] }))
    .filter((found) => open.get(found.engram_id))
    .slice(0, limit);
}

/**
 * The records about the same thing, by TF-IDF. FTS5 already keeps every word's records up to date as they are saved, so
 * the counts are always current and there is no second table to keep.
 */
export function alike(db: DatabaseSync, id: string, limit: number): Learned[] {
  const mine = db.prepare("SELECT title, substr(content, 1, 8000) AS content, source_conversation_id AS talk FROM engrams WHERE engram_id = ? AND private = 0 AND redacted = 0")
    .get(id) as { title: string; content: string | null; talk: string | null } | undefined;
  if (!mine) return [];
  const times = new Map<string, number>();
  for (const w of tellingWords(`${mine.title} ${mine.content ?? ""}`)) times.set(w, (times.get(w) ?? 0) + 1);

  const total = Number((db.prepare("SELECT count(*) AS n FROM engrams WHERE private = 0 AND redacted = 0").get() as { n: number }).n);
  const most = Math.min(TOO_COMMON, Math.max(4, total * 0.2));
  const uses = db.prepare("SELECT count(*) AS n FROM (SELECT 1 FROM engrams_fts WHERE engrams_fts MATCH ? LIMIT ?)");
  const telling = [...times]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_WORDS_READ)
    .map(([word, n]) => ({ word, n, df: Number((uses.get(`"${word}"`, TOO_COMMON + 1) as { n: number }).n) }))
    .filter(({ df }) => df >= 2 && df <= most)
    .map(({ word, n, df }) => ({ word, weight: (1 + Math.log(n)) * Math.log((total + 1) / df) }))
    .sort((a, b) => b.weight - a.weight || (a.word < b.word ? -1 : 1))
    .slice(0, TELLING);
  if (telling.length < 3) return [];

  const holders = db.prepare(`
    SELECT e.engram_id AS id, e.word_count AS size
    FROM engrams_fts JOIN engrams e ON e.engram_id = engrams_fts.engram_id
    WHERE engrams_fts MATCH ? AND e.engram_id != ? AND e.private = 0 AND e.redacted = 0
      AND (e.source_conversation_id IS NULL OR e.source_conversation_id IS NOT ?)
  `);
  const found = new Map<string, { sum: number; size: number; words: string[] }>();
  for (const { word, weight } of telling) {
    for (const row of holders.all(`"${word}"`, id, mine.talk) as Array<{ id: string; size: number }>) {
      const hit = found.get(row.id) ?? { sum: 0, size: row.size, words: [] };
      hit.sum += weight;
      hit.words.push(word);
      found.set(row.id, hit);
    }
  }
  // A text with few telling words matches by chance, so it is judged as if it had at least five.
  const all = telling.reduce((sum, t) => sum + t.weight, 0) * Math.max(1, 5 / telling.length);
  return [...found]
    // Long texts hold many words by chance, so they need more in common.
    .map(([engram_id, { sum, size, words }]) => ({ engram_id, weight: round((sum / all) * Math.min(1, Math.sqrt(500 / Math.max(1, size)))), words }))
    .filter((hit) => hit.words.length >= 2 && hit.weight >= MIN_ALIKE)
    .sort((a, b) => b.weight - a.weight || (a.engram_id < b.engram_id ? 1 : -1))
    .slice(0, limit)
    .map((hit) => ({ ...hit, words: hit.words.slice(0, 3) }));
}

export interface TopicGroup { words: string[]; engrams: Array<{ engram_id: string; title: string }> }

/** What the newest kept records are about. Worked out when asked, and kept nowhere. */
export function topicsOf(db: DatabaseSync, newest = 500): TopicGroup[] {
  const rows = db.prepare(`
    SELECT engram_id, title, substr(content, 1, 2000) AS content FROM engrams
    WHERE private = 0 AND redacted = 0 AND shelf = 'kept' ORDER BY created_at DESC, engram_id LIMIT ?
  `).all(newest) as Array<{ engram_id: string; title: string; content: string | null }>;
  return findTopics(rows.map((r) => tellingWords(`${r.title} ${r.content ?? ""}`)))
    .map(({ words, members }) => ({ words, engrams: members.map((m) => ({ engram_id: rows[m]!.engram_id, title: rows[m]!.title })) }));
}

const round = (n: number) => Math.round(n * 1000) / 1000;
