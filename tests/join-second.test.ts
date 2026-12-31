// The new writing and answering of the second join, each given made-up keys built from pieces.
import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CortexEngine } from "../src/engine.js";
import { handleIpcRequest } from "../src/ipc/server.js";
import { backfillProvenance } from "../src/ingest/provenance.js";
import { backfillTitlesAndSpaces } from "../src/ingest/titles.js";

const KEY = `${"gh" + "p_"}a1b2c3d4e5f6g7h8j9k0a1b2c3d4e5f6g7h8`;
const CORE = KEY.slice(4, 16);

function home() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-second-"));
  const engine = new CortexEngine({ homeDir: join(dir, "home") });
  const sql = <T,>(body: (db: DatabaseSync) => T) => {
    const db = new DatabaseSync(engine.config.dbPath);
    try {
      return body(db);
    } finally {
      db.close();
    }
  };
  return {
    engine, sql,
    /** A row as a build without the rule left it in the index. */
    old(content: string) {
      const e = engine.append({ author_role: "self", shelf: "kept", source_platform: "claude", source_app: "claude-code", title: "made up", content: "made up" });
      sql((db) => {
        db.prepare("UPDATE engrams SET title = ?, content = ?, display_title = NULL WHERE engram_id = ?").run(`deploy ${KEY}`, content, e.engram_id);
        db.prepare("UPDATE engrams_fts SET title = ?, content = ? WHERE engram_id = ?").run(`deploy ${KEY}`, content, e.engram_id);
      });
      return e.engram_id;
    },
    close() {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

it("cuts no key into a session title, wherever it falls in the first turn", () => {
  for (const lead of [0, 20, 30, 40, 50, 60, 70]) {
    const r = home();
    try {
      r.engine.ingestSession({ session_id: "talk", source_app: "claude-code", turns: [{ turn_index: 1, author_role: "self", content: `${"cable ".repeat(20).slice(0, lead)} ${KEY} for the deploy` }] } as Parameters<CortexEngine["ingestSession"]>[0]);
      const titles = r.sql((db) => JSON.stringify(db.prepare("SELECT title, display_title FROM engrams").all()));
      assert.ok(!titles.toLowerCase().includes(CORE.slice(0, 6)), `key cut into a title at ${lead}`);
    } finally {
      r.close();
    }
  }
});

it("backfills titles and pasted text from old rows without their keys", () => {
  const r = home();
  try {
    r.old(`${"word ".repeat(10)}${KEY} then a long pasted line about the harbour crane and its cable`);
    backfillTitlesAndSpaces(r.engine, { apply: true });
    backfillProvenance(r.engine, { apply: true });
    const written = r.sql((db) => JSON.stringify([
      db.prepare("SELECT display_title, space_name, subproject FROM engrams").all(),
      db.prepare("SELECT * FROM engram_provenance").all(),
      db.prepare("SELECT * FROM fts_human_delta").all(),
    ]));
    assert.ok(!written.includes(CORE), "a backfill wrote a key");
  } finally {
    r.close();
  }
});

it("stores no key in a pasted part, however it is handed over", () => {
  const r = home();
  try {
    const id = r.old("made up");
    r.engine.index.upsertProvenance({ engram_id: id, origin: "origin:external-pasted", prompt_lineage_id: null, canonical_origin_id: null, human_delta: `mine: ${KEY}`, pasted_mixed_override: false, boost_multiplier: 1, updated_at: new Date().toISOString() } as Parameters<CortexEngine["index"]["upsertProvenance"]>[0]);
    const written = r.sql((db) => JSON.stringify([db.prepare("SELECT * FROM engram_provenance").all(), db.prepare("SELECT * FROM fts_human_delta").all(), db.prepare("SELECT content FROM fts_human").all()]));
    assert.ok(written.includes("mine") && !written.includes(CORE));
  } finally {
    r.close();
  }
});

it("answers the app's calls without the key an old row holds", () => {
  const r = home();
  try {
    const id = r.old(`run it with ${KEY} on the harbour crane`);
    for (const [method, params] of [["ipc_read_engram", { engram_id: id }], ["ipc_search", { query: "crane" }], ["ipc_graph_nodes_page", { limit: 10 }]] as const) {
      const answer = JSON.stringify(handleIpcRequest(r.engine, { jsonrpc: "2.0", id: 1, method, params }));
      assert.ok(answer.includes(id), `${method} answered nothing`);
      assert.ok(!answer.includes(CORE), `${method} answered the key`);
    }
  } finally {
    r.close();
  }
});
