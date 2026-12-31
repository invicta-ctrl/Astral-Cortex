// A title is made of the record's own words. Words of one record that stand on others outlive its redaction.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CortexEngine } from "../src/engine.js";
import { backfillTitlesAndSpaces } from "../src/ingest/titles.js";
import { handleIpcRequest } from "../src/ipc/server.js";

const MARK = "quokka";

test("redacting a session's first turn leaves its words on no record, in the index, search, answers or after a rebuild", () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-title-"));
  const engine = new CortexEngine({ homeDir: dir });
  const db = (engine.index as unknown as { db: { prepare(sql: string): { all(): unknown[] } } }).db;
  const session = { session_id: "11111111-2222-3333-4444-555555555555", source_app: "claude-code", project_slug: "harbour" };
  const at = (n: number) => `2026-12-01T10:0${n}:00Z`;
  const ledger = (at: string): string => readdirSync(at).map((name) => {
    const path = join(at, name);
    return statSync(path).isDirectory() ? ledger(path) : name.endsWith(".ndjson") ? readFileSync(path, "utf8") : "";
  }).join("");
  const shown = () => JSON.stringify([
    ...["engrams", "engrams_fts", "fts_human", "fts_ai", "fts_human_delta", "engram_provenance"].map((t) => db.prepare(`SELECT * FROM ${t}`).all()),
    engine.index.search({ query: MARK, limit: 20 }),
    handleIpcRequest(engine, { jsonrpc: "2.0", id: 1, method: "ipc_search", params: { query: MARK, shelf: "all" } }).result,
    handleIpcRequest(engine, { jsonrpc: "2.0", id: 2, method: "ipc_graph_nodes_page", params: { shelf: "all", limit: 50 } }).result,
  ]);
  try {
    const first = engine.ingestSession({ ...session, turns: [
      { turn_index: 0, author_role: "self", content: `The ${MARK} enclosure plan needs a new gate.`, occurred_at: at(0) },
      { turn_index: 1, author_role: "ai", content: "Here is a drawing of the gate.", occurred_at: at(1) },
      { turn_index: 2, author_role: "self", content: "ok", occurred_at: at(2) },
    ] }).ingested_ids;
    const later = engine.ingestSession({ ...session, turns: [{ turn_index: 3, author_role: "ai", content: "The hinge is ordered.", occurred_at: at(3) }] }).ingested_ids;
    backfillTitlesAndSpaces(engine, { apply: true });
    for (const id of [...first.slice(1), ...later]) {
      const row = engine.index.getPublicEngram(id)!;
      assert.ok(!`${row.title} ${row.display_title}`.includes(MARK), `another record carries the words: ${row.display_title}`);
    }
    assert.ok(String(engine.index.getPublicEngram(later[0]!)!.display_title).includes("hinge"), "a title comes from the record's own words");

    engine.redact(first[0]!);
    assert.ok(!shown().includes(MARK), "shown after redaction");
    assert.ok(!ledger(dir).includes(MARK), "in the ledger after redaction");
    engine.index.rebuild(engine.ledger.readAll());
    backfillTitlesAndSpaces(engine, { apply: true });
    assert.ok(!shown().includes(MARK), "shown after a rebuild");
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
