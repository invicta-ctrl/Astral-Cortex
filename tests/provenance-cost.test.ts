// What a save may cost: a bounded number of rows in the shingle table, whatever the length of the record.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CortexEngine } from "../src/engine.js";

const words = (salt: string, n: number) => Array.from({ length: n }, (_, i) => `${salt}${(i * 7 + 3).toString(36)}x`).join(" ");

function withEngine(run: (engine: CortexEngine, rows: (id: string) => number) => void) {
  const dir = mkdtempSync(join(tmpdir(), "cortex-cost-"));
  const engine = new CortexEngine({ homeDir: dir });
  const db = (engine.index as unknown as { db: { prepare(sql: string): { get(id: string): { n: number } } } }).db;
  try {
    run(engine, (id) => db.prepare("SELECT COUNT(*) AS n FROM shingle_keys WHERE engram_id = ?").get(id).n);
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const save = (engine: CortexEngine, author_role: "self" | "ai" | "other", content: string, created_at?: string) =>
  engine.append({ author_role, shelf: "kept", source_platform: "manual", title: "note", content, ...(created_at ? { created_at } : {}) });

test("a save keeps a bounded number of shingles, and none for the words of others", () => withEngine((engine, rows) => {
  assert.ok(rows(save(engine, "self", words("own", 3000)).engram_id) <= 24);
  assert.ok(rows(save(engine, "ai", words("ai", 3000)).engram_id) <= 400);
  assert.equal(rows(save(engine, "other", words("tool", 300)).engram_id), 0);
}));

test("text that very many records share is kept for the first of them only", () => withEngine((engine, rows) => {
  const common = words("same", 40);
  const held = Array.from({ length: 12 }, () => rows(save(engine, "ai", common).engram_id));
  assert.ok(held[0]! > 0);
  assert.equal(held[11], 0);
}));

test("copies are still found, also for a record older than the ones already held", () => withEngine((engine) => {
  const reply = words("reply", 700);
  const ai = save(engine, "ai", reply, "2026-01-01T00:00:00Z");
  const passage = reply.split(" ").slice(300, 420).join(" ");
  const pasted = save(engine, "self", passage, "2026-02-01T00:00:00Z");
  assert.equal(engine.index.getProvenance(pasted.engram_id)?.origin, "origin:ai-drafted-pasted");
  assert.equal(engine.index.getProvenance(pasted.engram_id)?.canonical_origin_id, ai.engram_id);

  const thought = words("mine", 60);
  const first = save(engine, "self", thought, "2026-01-05T00:00:00Z");
  for (let i = 1; i <= 7; i++) save(engine, "self", thought, `2026-03-0${i}T00:00:00Z`);
  const imported = save(engine, "self", thought, "2026-01-06T00:00:00Z");
  assert.equal(engine.index.getProvenance(imported.engram_id)?.origin, "origin:own-reused");
  assert.equal(engine.index.getProvenance(imported.engram_id)?.canonical_origin_id, first.engram_id);
}));
