import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine } from "../src/engine.js";
import { findTopics, tellingWords } from "../src/index/topics.js";

const DAY = 86_400_000;
const reader = { client_id: "reader", tier: "read" as const };

function withEngine(work: (engine: CortexEngine, root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "astral-learning-"));
  const engine = new CortexEngine({ homeDir: join(root, "home"), vaultDir: join(root, "vault"), dbPath: join(root, "index", "cortex.sqlite") });
  try {
    work(engine, root);
  } finally {
    engine.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const add = (engine: CortexEngine, title: string, content: string, extra = {}) =>
  engine.append({ author_role: "self", shelf: "kept", source_platform: "manual", title, content, ...extra }).engram_id;

const inferred = (engine: CortexEngine, id: string, now?: number) => engine.index.getNeighbors(id, "inferred", now);

const FILLER = ["Bread recipe with sourdough starter", "Guitar chords for the evening", "Train tickets to the coast", "Repotting the kitchen basil", "Watering plan for ferns", "Old camera battery notes", "Running shoes worn out", "Letter to the landlord"];

test("records about the same thing are found by their rarer words, and unrelated ones are not", () => withEngine((engine) => {
  const beam = add(engine, "Beam curing", "Moist curing raises concrete strength at 28 days for each beam specimen.");
  const other = add(engine, "Cylinder results", "Concrete strength after curing: the cylinder specimen broke late.");
  FILLER.forEach((t) => add(engine, t, `${t}. Nothing else today.`));
  const edges = inferred(engine, beam);
  assert.deepEqual(edges.map((e) => e.target_id), [other]);
  assert.equal(edges[0]!.relation, "inferred");
  assert.ok(edges[0]!.weight > 0 && edges[0]!.weight <= 1);
}));

test("the vocabulary follows the records: a word that becomes common stops linking them", () => withEngine((engine) => {
  const one = add(engine, "Budget draft", "Payroll and equipment.");
  const two = add(engine, "Budget review", "Payroll and equipment.");
  FILLER.forEach((t) => add(engine, t, t));
  assert.deepEqual(inferred(engine, one).map((e) => e.target_id), [two]);
  for (let i = 0; i < 12; i++) add(engine, `Entry ${i}`, "budget payroll equipment draft review");
  assert.deepEqual(inferred(engine, one), []);
}));

test("opening two records in one sitting ties them; once is chance, twice shows, and disuse forgets", () => withEngine((engine) => {
  const a = add(engine, "Site visit", "Checked the scaffold.");
  const b = add(engine, "Supplier call", "Asked for prices.");
  engine.policy.getEngram(reader, a);
  engine.policy.getEngram(reader, b);
  assert.deepEqual(inferred(engine, a), [], "one visit is not a habit");
  engine.policy.getEngram(reader, a);
  const [tie] = inferred(engine, a);
  assert.equal(tie!.target_id, b);
  assert.equal(inferred(engine, b)[0]!.target_id, a, "it works from both sides");
  assert.deepEqual(inferred(engine, a, Date.now() + 60 * DAY), [], "it fades");
  assert.equal(engine.index.getNeighbors(a, "provenance").length, 0, "other relations stay as written");
}));

test("a bond approaches 1 without passing it, and a record keeps only its strongest twelve", () => withEngine((engine) => {
  const hub = add(engine, "Hub", "center");
  const now = Date.now();
  const others = Array.from({ length: 20 }, (_, i) => add(engine, `Spoke ${i}`, `spoke ${i}`));
  for (let i = 0; i < 200; i++) engine.index.noteUsedTogether(hub, others[0]!, now);
  others.slice(1).forEach((id) => { engine.index.noteUsedTogether(hub, id, now); });
  const bonds = engine.index.exportState().bonds!;
  assert.equal(bonds.length, 12);
  assert.ok(Math.max(...bonds.map((b) => b.weight)) <= 1);
  assert.ok(bonds.some((b) => [b.a, b.b].includes(others[0]!)), "the strongest stays");
}));

test("a new pair can still grow on a record that already has twelve strong ones", () => withEngine((engine) => {
  const hub = add(engine, "Hub", "center");
  const old = Array.from({ length: 12 }, (_, i) => add(engine, `Spoke ${i}`, `spoke ${i}`));
  const now = Date.now();
  for (const id of old) for (let i = 0; i < 5; i++) engine.index.noteUsedTogether(hub, id, now);
  const fresh = add(engine, "Fresh", "fresh");
  for (let i = 0; i < 12; i++) engine.index.noteUsedTogether(hub, fresh, now);
  assert.equal(inferred(engine, hub, now)[0]!.target_id, fresh);
  assert.equal(engine.index.exportState().bonds!.length, 12);
}));

test("private and redacted records are never linked, and redacting forgets the bond", () => withEngine((engine) => {
  const a = add(engine, "Loan plan", "Mortgage interest schedule.");
  const hidden = add(engine, "Loan plan two", "Mortgage interest schedule.", { private: true });
  const gone = add(engine, "Loan plan three", "Mortgage interest schedule.");
  FILLER.forEach((t) => add(engine, t, t));
  engine.index.noteUsedTogether(a, hidden);
  engine.index.noteUsedTogether(a, hidden);
  engine.index.noteUsedTogether(a, gone);
  engine.index.noteUsedTogether(a, gone);
  engine.redact(gone);
  assert.deepEqual(inferred(engine, a), []);
  assert.ok(!engine.index.exportState().bonds!.some((b) => [b.a, b.b].includes(gone)));
}));

test("nothing is learned or returned past the switches", () => withEngine((engine) => {
  const a = add(engine, "One", "first");
  const b = add(engine, "Two", "second");
  engine.index.setWritingOff(true);
  for (const id of [a, b, a, b]) engine.policy.getEngram(reader, id);
  assert.deepEqual(engine.index.exportState().bonds, []);
  engine.index.setWritingOff(false);
  engine.index.setReadingOff(true);
  for (const id of [a, b, a, b]) assert.equal(engine.policy.getEngram(reader, id).error, "READING_OFF");
  assert.deepEqual(engine.index.exportState().bonds, []);
}));

test("bonds survive a rebuild and travel with the saved state; an older state without them still loads", () => withEngine((engine) => {
  const a = add(engine, "One", "first");
  const b = add(engine, "Two", "second");
  engine.index.noteUsedTogether(a, b);
  engine.index.rebuild(engine.ledger.readAll());
  assert.equal(engine.index.exportState().bonds!.length, 1);
  const { bonds, ...older } = engine.index.exportState();
  engine.index.rebuild(engine.ledger.readAll(), { ...older, bonds });
  assert.deepEqual(engine.index.exportState().bonds, bonds);
  engine.index.rebuild(engine.ledger.readAll(), older);
  assert.deepEqual(engine.index.exportState().bonds, []);
}));

const SUBJECTS: Record<string, string[]> = {
  concrete: ["concrete curing strength cylinder", "curing concrete cylinder water", "strength of concrete after curing", "cylinder strength concrete mix"],
  garden: ["tomato seedlings soil sunlight", "soil and compost for tomato", "sunlight for tomato seedlings", "seedlings need soil sunlight"],
  music: ["guitar chords song practice", "practice song on guitar", "chords for the new song guitar", "guitar practice chords"],
};

test("topics: finds the subjects without being told them, leaves strays out, and repeats itself exactly", () => {
  const texts = [...Object.values(SUBJECTS).flat(), "passport renewal appointment", "dentist invoice", "umbrella left on the bus"].map(tellingWords);
  const topics = findTopics(texts);
  assert.deepEqual(topics.map((t) => t.members).sort((a, b) => a[0]! - b[0]!), [[0, 1, 2, 3], [4, 5, 6, 7], [8, 9, 10, 11]]);
  assert.ok(topics.find((t) => t.members[0] === 0)!.words.includes("concrete"));
  assert.deepEqual(findTopics(texts), topics);
  assert.deepEqual(findTopics([]), []);
  assert.deepEqual(findTopics(FILLER.map(tellingWords)), [], "no topic where there is none");
});

test("a new record is saved without reading the whole search table, and lookups stay quick at 10,000 records", () => withEngine((engine) => {
  const vocabulary = Array.from({ length: 6000 }, (_, i) => `w${i.toString(36)}q`);
  let seed = 7;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const text = () => Array.from({ length: 60 }, () => vocabulary[Math.floor(6000 * next() ** 3)]).join(" ");
  const make = (i: number) => ({
    engram_id: `eng_${String(i).padStart(26, "0")}`, schema_version: "1.1.0", created_at: new Date(1.7e12 + i * 1000).toISOString(), author_role: "self", shelf: "kept",
    source_platform: "manual", source_conversation_id: null, title: text().slice(0, 30), content: text(), redacted: false, private: false, pasted_mixed: false, word_count: 60,
    tags: [], project_slug: null, version_of: null, crypto: { salt: null, payload_hash: "p", prev_hash: "0", envelope_hash: `h${i}` }, synapses: [],
  }) as Parameters<typeof engine.index.indexEngram>[0];
  const time = (work: (i: number) => void, n: number) => {
    const from = performance.now();
    for (let i = 0; i < n; i++) work(i);
    return (performance.now() - from) / n;
  };
  // The same work on a hundred records first, in the same run: a busy PC slows both, reading a whole table only the second.
  engine.index.rebuild(Array.from({ length: 100 }, (_, i) => make(i)));
  const smallSave = time((i) => engine.index.indexEngram(make(20_000 + i)), 100);
  const smallLearn = time((i) => engine.index.noteUsedTogether(make(i).engram_id, make(i + 1).engram_id), 99);
  engine.index.rebuild(Array.from({ length: 10_000 }, (_, i) => make(i)));
  const save = time((i) => engine.index.indexEngram(make(10_000 + i)), 100);
  const neighbors = time((i) => engine.index.getNeighbors(make(i).engram_id), 50);
  const learn = time((i) => engine.index.noteUsedTogether(make(i).engram_id, make(i + 1).engram_id), 100);
  const topics = time(() => engine.index.topics(), 1);
  console.log(`  10,000 records, ms each: save ${save.toFixed(2)}, neighbors ${neighbors.toFixed(1)}, learn ${learn.toFixed(2)}, topics ${topics.toFixed(0)}`);
  assert.ok(save < Math.max(20, 6 * smallSave), `save ${save.toFixed(2)} ms against ${smallSave.toFixed(2)} on a hundred records`);
  assert.ok(learn < Math.max(20, 6 * smallLearn), `learn ${learn.toFixed(2)} ms against ${smallLearn.toFixed(2)} on a hundred records`);
  assert.ok(neighbors < 200 && topics < 2000);
}));
