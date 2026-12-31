// The last points before the join goes up: titles made at sending, doubtful text withheld from answers, a save that
// stands when what follows it fails, and the old lookup rows of an older index. All data here is made up.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { CortexEngine } from "../src/engine.js";
import { catchUp } from "../src/home.js";
import { handleIpcRequest } from "../src/ipc/server.js";
import { PartitionedLedger } from "../src/ledger/store.js";
import { toToolResult } from "../src/mcp/server.js";
import { syncCortexCloud } from "../src/sync/cloud.js";

const KEY = `${"gh" + "p_"}a1B2c3D4e5F6g7H8j9K0a1B2c3D4e5F6g7H8`;
const DOUBT = `the password is "${"Blue$" + "Horse42"}"`;

function home(run: (engine: CortexEngine, dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-audit-a-"));
    const engine = new CortexEngine({ homeDir: join(dir, "home") });
    try {
      await run(engine, dir);
    } finally {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test("a session turn is sent under a title of its own words, whatever title was stored", home(async (engine, dir) => {
  // As an older build stored it: every turn under the first turn's words.
  engine.append({ author_role: "ai", shelf: "kept", source_platform: "claude", source_app: "claude-code", title: "Quokka enclosure plan", content: "The hinge is ordered today.", idempotency_key: "session:talk:2:abc" });
  engine.append({ author_role: "self", shelf: "kept", source_platform: "manual", title: "Gate notes", content: "Measure twice." });
  let sent = "";
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/sync/outbox")) return Response.json({ items: [] });
    if (url.endsWith("/api/sync/state")) return Response.json({ sync_hash: "", rule: 1 });
    if (url.endsWith("/api/sync/manifest")) return Response.json({ engrams: {}, folios: {}, digests: {} });
    sent += String(init?.body ?? "");
    return Response.json({ ok: true });
  }) as typeof fetch;
  mkdirSync(join(dir, "ai"), { recursive: true });
  await syncCortexCloud(engine, { baseUrl: "https://cortex.example.test", token: "0".repeat(32), aiSessionsDir: join(dir, "ai"), fetchImpl });
  assert.ok(sent.includes("The hinge is ordered today") && sent.includes("Gate notes"));
  assert.ok(!sent.toLowerCase().includes("quokka"), "another record's words were sent");
}));

test("answers over IPC and MCP withhold doubtful text, and say so", home((engine) => {
  const id = engine.append({ author_role: "self", shelf: "kept", source_platform: "manual", title: "Gate", content: `For the harbour gate ${DOUBT} today.` }).engram_id;
  for (const [method, params] of [["ipc_read_engram", { engram_id: id }], ["ipc_search", { query: "harbour" }], ["ipc_graph_nodes_page", { limit: 10 }]] as const) {
    const answer = JSON.stringify(handleIpcRequest(engine, { jsonrpc: "2.0", id: 1, method, params }));
    assert.ok(answer.includes(id), `${method} answered nothing`);
    assert.ok(!answer.includes("Horse42"), `${method} answered the doubtful text`);
  }
  assert.ok(JSON.stringify(handleIpcRequest(engine, { jsonrpc: "2.0", id: 1, method: "ipc_read_engram", params: { engram_id: id } })).includes('"withheld":"may hold a key"'));
  const tool = toToolResult(engine.policy.getEngram({ client_id: "reader-app", tier: "read" }, id)).content[0]!.text;
  assert.ok(tool.includes("Gate") && !tool.includes("Horse42") && tool.includes("may hold a key"));
}));

test("a save stands when what follows it fails", home((engine) => {
  engine.index.insertEngramShingles = () => { throw new Error("disk trouble"); };
  const saved = engine.append({ author_role: "self", shelf: "kept", source_platform: "manual", title: "t", content: "one two three four five six seven eight" });
  assert.equal(engine.ledger.readAll().length, 1);
  assert.equal(engine.index.listRecordMarks().has(saved.engram_id), true);
  assert.equal(engine.index.getProvenance(saved.engram_id), null, "half a provenance record was kept");
}));

test("a record carried over from a former folder loses its keys on the way, once", () => {
  const root = mkdtempSync(join(tmpdir(), "cortex-carry-"));
  const before = { home: process.env.ASTRAL_CORTEX_HOME, local: process.env.LOCALAPPDATA };
  process.env.LOCALAPPDATA = join(root, "local");
  process.env.ASTRAL_CORTEX_HOME = join(root, "current");
  try {
    mkdirSync(join(root, "old", "ledger"), { recursive: true });
    new PartitionedLedger(join(root, "old", "ledger")).append({ author_role: "self", source_platform: "claude", title: `deploy ${KEY}`, content: `run it with ${KEY}` });
    assert.equal(catchUp(join(root, "old")).carried, 1);
    assert.ok(!readFileSync(join(root, "current", "ledger", "engrams_self.ndjson"), "utf8").includes(KEY.slice(4, 24)), "the key was carried");
    assert.equal(catchUp(join(root, "old")).carried, 0);
  } finally {
    if (before.home === undefined) delete process.env.ASTRAL_CORTEX_HOME;
    else process.env.ASTRAL_CORTEX_HOME = before.home;
    if (before.local !== undefined) process.env.LOCALAPPDATA = before.local;
    rmSync(root, { recursive: true, force: true });
  }
});

// As a build at 0f9dfd4 wrote them.
const OLD_ROWS = `CREATE TABLE IF NOT EXISTS engram_shingles (
        shingle_hash TEXT NOT NULL,
        engram_id TEXT NOT NULL,
        author_role TEXT NOT NULL,
        created_at TEXT NOT NULL,
        n INTEGER NOT NULL DEFAULT 5,
        PRIMARY KEY (shingle_hash, engram_id)
      );
      CREATE INDEX IF NOT EXISTS idx_engram_shingles_hash_time ON engram_shingles(shingle_hash, created_at);
      CREATE INDEX IF NOT EXISTS idx_engram_shingles_engram ON engram_shingles(engram_id);`;

function olderIndex(schema: string, run: (open: () => CortexEngine, sql: (text: string) => unknown, older: (engramId: string) => void) => void) {
  const dir = mkdtempSync(join(tmpdir(), "cortex-old-rows-"));
  const file = join(dir, "cortex.sqlite");
  const sql = (text: string) => {
    const db = new DatabaseSync(file);
    try {
      return /^select/i.test(text) ? db.prepare(text).get() : db.exec(text);
    } finally {
      db.close();
    }
  };
  const open = () => new CortexEngine({ homeDir: join(dir, "home"), dbPath: file });
  try {
    open().close();
    const older = (engramId: string) => {
      sql(schema);
      sql(`INSERT INTO engram_shingles VALUES ('aa', '${engramId}', 'self', '2026-01-01', 5), ('bb', 'eng_other', 'self', '2026-01-01', 5)`);
    };
    run(open, sql, older);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const tables = "SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE '%engram_shingles%'";

test("an older build's lookup rows are dropped at the first opening, once", () => olderIndex(OLD_ROWS, (open, sql, older) => {
  older("eng_old");
  open().close();
  assert.deepEqual({ ...(sql(tables) as object) }, { n: 0 });
  open().close();
  // Written again by the older build: left there, and a redaction still takes the record's rows.
  let engine = open();
  const kept = engine.append({ author_role: "self", shelf: "kept", source_platform: "manual", title: "t", content: "one two three" }).engram_id;
  engine.close();
  older(kept);
  engine = open();
  engine.redact(kept);
  engine.close();
  assert.deepEqual({ ...(sql("SELECT COUNT(*) AS n FROM engram_shingles") as object) }, { n: 1 });
}));

test("a table of another form is not dropped", () => olderIndex("CREATE TABLE engram_shingles (shingle_hash TEXT, engram_id TEXT, author_role TEXT, created_at TEXT, n INTEGER, weight REAL);", (open, sql, older) => {
  sql("CREATE TABLE engram_shingles (shingle_hash TEXT, engram_id TEXT, author_role TEXT, created_at TEXT, n INTEGER, weight REAL);");
  sql("INSERT INTO engram_shingles VALUES ('aa', 'eng_a', 'self', '2026-01-01', 5, 1.0)");
  open().close();
  assert.deepEqual({ ...(sql("SELECT COUNT(*) AS n FROM engram_shingles") as object) }, { n: 1 });
}));
