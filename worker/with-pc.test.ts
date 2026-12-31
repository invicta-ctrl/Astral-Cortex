// The PC's own sync against the Worker: run by hand with `bun test ./worker/with-pc.test.ts`, after `npm ci`. CI does
// not run it, since the Worker's job installs no packages and the PC side needs them.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine } from "../src/engine";
import { syncCortexCloud } from "../src/sync/cloud";
import worker, { type D1Database, type D1PreparedStatement, type Env } from "./src/index";

const TOKEN = "fedcba9876543210fedcba9876543210";

// Tests written before grants send the owner's token to /mcp. Here it is swapped for the access token of a grant, made
// straight in the database, which is what a connected app would hold.
const held = new WeakMap<Env, string>();
async function grantFor(env: Env) {
  const origin = `https://astral-cortex.example.test`;
  const host = { Host: "astral-cortex.example.test" };
  const post = (path: string, fields: Record<string, string>) => worker.fetch(new Request(`${origin}${path}`, { method: "POST", headers: { ...host, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() }), env);
  const redirect = "https://claude.ai/api/mcp/auth_callback";
  const client = ((await (await worker.fetch(new Request(`${origin}/register`, { method: "POST", headers: { ...host, "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "Test", redirect_uris: [redirect], token_endpoint_auth_method: "none" }) }), env)).json()) as any).client_id;
  const verifier = "w".repeat(64);
  const approved = await post("/authorize", { client_id: client, redirect_uri: redirect, response_type: "code", code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"), action: "approve", key: TOKEN });
  const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
  return ((await (await post("/token", { grant_type: "authorization_code", code, code_verifier: verifier, client_id: client, redirect_uri: redirect })).json()) as any).access_token as string;
}
const app = {
  async fetch(request: Request, env: Env) {
    const path = new URL(request.url).pathname;
    if ((path === "/mcp" || path === "/") && request.method === "POST" && request.headers.get("authorization") === `Bearer ${TOKEN}`) {
      if (!held.has(env)) held.set(env, await grantFor(env));
      const headers = new Headers(request.headers);
      headers.set("authorization", `Bearer ${held.get(env)}`);
      return worker.fetch(new Request(request, { headers }), env);
    }
    return worker.fetch(request, env);
  },
};
const HOST = "astral-cortex.example.test";
const ORIGIN = `https://${HOST}`;

function makeMemoryD1(): D1Database {
  const sqlite = new Database(":memory:");
  sqlite.exec(readFileSync(join(import.meta.dir, "schema.sql"), "utf8"));
  const wrap = (sql: string, params: unknown[] = []): D1PreparedStatement => ({
    bind: (...vals: unknown[]) => wrap(sql, vals),
    first: async <T,>() => (sqlite.query(sql).get(...(params as any[])) as T | null) ?? null,
    all: async <T,>() => ({ results: sqlite.query(sql).all(...(params as any[])) as T[], success: true }),
    run: async () => {
      sqlite.query(sql).run(...(params as any[]));
      return { results: [], success: true };
    },
  });
  return {
    prepare: (q: string) => wrap(q),
    batch: async (stmts: D1PreparedStatement[]) => {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out as any;
    },
  };
}

const AUTH = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", Host: HOST };
const call = async (env: Env, path: string, body?: object) =>
  (await (await app.fetch(new Request(`${ORIGIN}${path}`, { method: body ? "POST" : "GET", headers: AUTH, ...(body ? { body: JSON.stringify(body) } : {}) }), env)).json()) as any;
const toolText = async (env: Env, name: string, args: object = {}) =>
  String((await call(env, "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).result.content[0].text);

/** A row as an older build left it: straight into the database. */
const stored = (db: D1Database, id: string, author: string, words: string, more: { shelf?: string; app?: string; at?: string } = {}) =>
  db.batch([
    db.prepare("INSERT INTO engrams (engram_id, created_at, shelf, author_role, source_platform, source_app, title, content, project_slug, tags_json, redacted, sha256, updated_at) VALUES (?, ?, ?, ?, 'manual', ?, ?, ?, NULL, '[]', 0, 'h', 'now')")
      .bind(id, more.at ?? "2026-12-29T00:00:00Z", more.shelf ?? "kept", author, more.app ?? "claude-code", words, words),
    db.prepare("INSERT INTO engrams_fts (rowid, engram_id, title, content, tags) SELECT rowid, engram_id, title, content, '' FROM engrams WHERE engram_id = ?").bind(id),
  ]);

test("astral-cortex-worker with the PC's own sync: under the old Worker an authorless note waits, under the new one it arrives as stored", async () => {
  const db = makeMemoryD1();
  const env: Env = { DB: db, CORTEX_TOKEN: TOKEN, CORTEX_PUBLIC_HOST: HOST };
  // What the Worker in use today writes for a phone save: a row marked as the owner's, and an outbox item with no author.
  const at = "2026-12-30T01:00:00Z";
  await stored(db, "cloud_1", "self", "Saved from the phone", { app: "astral-cortex-cloud", at });
  await db.prepare("INSERT INTO sync_outbox (op, idempotency_key, payload_json, created_at, pulled) VALUES ('save_research', 'cloud:old:1', ?, ?, 0)")
    .bind(JSON.stringify({ title: "Saved from the phone", content: "Saved from the phone", project_slug: null, tags: [], shelf: "kept", created_at: at, idempotency_key: "cloud:old:1" }), at).run();

  const dir = mkdtempSync(join(tmpdir(), "cortex-both-"));
  const engine = new CortexEngine({ homeDir: join(dir, "home") });
  let old = true;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    // The Worker in use today: the outbox as it lies, and no word of the rule.
    if (old && url.pathname === "/api/sync/outbox") return Response.json({ items: (await db.prepare("SELECT id, op, idempotency_key, payload_json, created_at FROM sync_outbox WHERE pulled = 0 ORDER BY id").all()).results });
    if (old && url.pathname === "/api/sync/state") return Response.json({ sync_hash: "" });
    return app.fetch(new Request(`${ORIGIN}${url.pathname}`, { method: init?.method ?? "GET", headers: AUTH, body: init?.body as string | undefined }), env);
  }) as typeof fetch;
  const sync = () => syncCortexCloud(engine, { baseUrl: ORIGIN, token: TOKEN, aiSessionsDir: join(dir, "ai"), fetchImpl });
  const waiting = async () => (await db.prepare("SELECT COUNT(*) AS n FROM sync_outbox WHERE pulled = 0").first<{ n: number }>())!.n;
  try {
    const first = await sync();
    expect([first.waiting_for_worker, await waiting(), engine.ledger.readAll().length, first.pushed.engrams]).toEqual([1, 1, 0, 0]);
    old = false;
    await toolText(env, "cortex_save_research", { title: "Written by the assistant", content: "Written by the assistant", author_role: "ai" });
    const second = await sync();
    expect([second.waiting_for_worker, await waiting()]).toEqual([0, 0]);
    expect(engine.ledger.readAll().map((e) => [e.title, e.author_role]).sort()).toEqual([["Saved from the phone", "self"], ["Written by the assistant", "ai"]]);
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("astral-cortex-worker with the PC's own sync: against a mirror that is not set up, it changes nothing", async () => {
  const db = makeMemoryD1();
  const env: Env = { DB: db, CORTEX_TOKEN: TOKEN, CORTEX_PUBLIC_HOST: HOST };
  await stored(db, "eng_old", "self", "cable");
  await db.prepare("DROP TABLE grants").run();
  const snapshot = async () => JSON.stringify(await Promise.all(["engrams", "folios", "digests", "settings", "sync_outbox"].map(async (t) => (await db.prepare(`SELECT * FROM ${t}`).all()).results)));
  const before = await snapshot();
  const dir = mkdtempSync(join(tmpdir(), "cortex-not-set-up-"));
  const engine = new CortexEngine({ homeDir: join(dir, "home") });
  try {
    engine.append({ author_role: "self", source_platform: "claude", title: "new", content: "new" });
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) =>
      app.fetch(new Request(`${ORIGIN}${new URL(String(input)).pathname}`, { method: init?.method ?? "GET", headers: AUTH, body: init?.body as string | undefined }), env)) as typeof fetch;
    const sync = (dryRun: boolean) => syncCortexCloud(engine, { baseUrl: ORIGIN, token: TOKEN, aiSessionsDir: join(dir, "ai"), fetchImpl, dryRun, allowWithdraw: true });
    expect((await sync(true)).dry_run).toBe(true);
    await expect(sync(false)).rejects.toThrow("NOT_SET_UP");
    expect(await snapshot()).toBe(before);
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
