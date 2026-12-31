import { PRIVATE_STAYS, rule } from "../src/sync/outbound";
import { Database } from "bun:sqlite";
import { expect, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import worker, { type D1Database, type D1PreparedStatement, type Env } from "./src/index";
import { createWorkerOAuth } from "./src/oauth";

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
    // Likewise for pushes written before the PC had to say that it applies the rule.
    if (path === "/api/sync/push" && request.method === "POST") {
      const body = (await request.clone().json()) as Record<string, unknown>;
      return worker.fetch(new Request(request, { body: JSON.stringify({ guard: 1, ...body }) }), env);
    }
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

test("astral-cortex-worker: MCP handshake, save_research -> outbox, FTS5 search, digests, and fail-closed reading_off", async () => {
  const env: Env = { DB: makeMemoryD1(), CORTEX_TOKEN: TOKEN, CORTEX_PUBLIC_HOST: HOST };
  const auth = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", Host: HOST };

  const rpc = async (method: string, params: object = {}) =>
    (await (await app.fetch(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
      env,
    )).json()) as any;

  expect((await rpc("ping")).result).toEqual({});
  expect((await rpc("resources/list")).result).toEqual({ resources: [] });
  expect((await rpc("unknown/x")).error.code).toBe(-32601);

  // Save research from phone -> stored in D1 AND queued in sync_outbox for PC pull (secret scrubbed!)
  const saved = await rpc("tools/call", {
    name: "cortex_save_research",
    arguments: {
      title: "Cloudflare Edge Note",
      content: "Deploy workers cleanly without sk-proj-1234567890abcdef1234567890 leaks.",
      project_slug: "astral",
      tags: ["cloudflare"],
    },
  });
  expect(saved.result.isError).toBe(false);
  expect(saved.result.content[0].text).toContain('"queued_for_pc_sync": true');

  const search = await rpc("tools/call", { name: "cortex_search", arguments: { query: "Cloudflare" } });
  expect(search.result.content[0].text).toContain("Cloudflare Edge Note");
  expect(search.result.content[0].text).not.toContain("sk-proj-1234567890");
  expect(search.result.content[0].text).toContain("[key removed: openai-key]");

  // Outbox contains 1 item ready for PC pull
  const out = await (await app.fetch(new Request(`${ORIGIN}/api/sync/outbox`, { headers: auth }), env)).json() as any;
  expect(out.items.length).toBe(1);

  // Push reading_off=true -> cortex_search fails closed
  await app.fetch(
    new Request(`${ORIGIN}/api/sync/push`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ settings: { reading_off: "true" } }),
    }),
    env,
  );
  const blocked = await rpc("tools/call", { name: "cortex_search", arguments: { query: "Cloudflare" } });
  expect(blocked.result.isError).toBe(true);
  expect(blocked.result.content[0].text).toContain("READING_OFF");
});

test("astral-cortex-worker OAuth: omits form-action CSP and prevents slow_down stacking", async () => {
  let clock = 1_700_000_000_000;
  let tokenCalls = 0;
  let state: "slow_down" | "ok" = "slow_down";
  const oauth = createWorkerOAuth({
    token: TOKEN,
    publicHost: HOST,
    resourceName: "Astral Cortex",
    keyPrefix: "astral-cortex",
    tokenLabel: "CORTEX_TOKEN",
    now: () => clock,
    github: { clientId: "Iv1.test", userId: 777 },
    fetch: async (url) => {
      if (url.includes("/login/device/code")) {
        return Response.json({ device_code: "dev1", user_code: "CORT-5678", expires_in: 900, interval: 5 });
      }
      if (url.includes("/login/oauth/access_token")) {
        tokenCalls++;
        return state === "slow_down"
          ? Response.json({ error: "slow_down", interval: 10 })
          : Response.json({ access_token: "gho_ok" });
      }
      return Response.json({ id: 777 });
    },
  });

  const redirect = "https://chatgpt.com/connector_platform_oauth_redirect";
  const challenge = createHash("sha256").update("v".repeat(64)).digest("base64url");
  const reg = await (await oauth.handle(new Request(`${ORIGIN}/register`, {
    method: "POST",
    headers: { Host: HOST, "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "ChatGPT", redirect_uris: [redirect], token_endpoint_auth_method: "none" }),
  }))!).json() as { client_id: string };
  const base = {
    client_id: reg.client_id,
    redirect_uri: redirect,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st1",
  };
  const post = (extra: Record<string, string>) => oauth.handle(new Request(`${ORIGIN}/authorize`, {
    method: "POST",
    headers: { Host: HOST, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...base, ...extra }).toString(),
  }))!;

  const s1 = await post({ action: "github" });
  expect(s1.headers.get("content-security-policy")).not.toContain("form-action");
  const html1 = await s1.text();
  expect(html1).toContain('data-wait="6"');
  const d1 = /name="device" value="([^"]+)"/.exec(html1)![1]!;

  clock += 2_000;
  expect(await (await post({ action: "check", device: d1 })).text()).toContain("not sent to GitHub");
  expect(tokenCalls).toBe(0);

  clock += 4_000;
  const s2 = await post({ action: "check", device: d1 });
  expect(tokenCalls).toBe(1);
  const html2 = await s2.text();
  expect(html2).toContain('data-wait="11"');
  const d2 = /name="device" value="([^"]+)"/.exec(html2)![1]!;
  clock += 5_000;
  await post({ action: "check", device: d2 });
  expect(tokenCalls).toBe(1);

  state = "ok";
  clock += 6_000;
  const ok = await post({ action: "check", device: d2 });
  expect(ok.status).toBe(303);
  expect(ok.headers.get("location")).toContain(redirect);
});

test("astral-cortex-worker D1 row-budget guard: zero UNINDEXED FTS5 deletes and zero COUNT(*) on /health", async () => {
  const src = readFileSync(join(import.meta.dir, "src", "index.ts"), "utf8");
  expect(src).not.toMatch(/DELETE\s+FROM\s+\w+_fts\s+WHERE\s+(?!rowid\b)/i);
  const healthBlock = src.slice(src.indexOf('pathname === "/health"'), src.indexOf("const oauthResp"));
  expect(healthBlock).not.toMatch(/SELECT\s+COUNT\(\*\)/i);

  let queries = 0;
  const base = makeMemoryD1();
  const countedDb: D1Database = {
    prepare: (q: string) => {
      const stmt = base.prepare(q);
      const wrapStmt = (s: D1PreparedStatement): D1PreparedStatement => ({
        bind: (...v: unknown[]) => wrapStmt(s.bind(...v)),
        first: async <T,>() => { queries++; return s.first<T>(); },
        all: async <T,>() => { queries++; return s.all<T>(); },
        run: async () => { queries++; return s.run(); },
      });
      return wrapStmt(stmt);
    },
    batch: async (stmts) => { queries += stmts.length; return base.batch(stmts); },
  };
  const env: Env = { DB: countedDb, CORTEX_TOKEN: TOKEN, CORTEX_PUBLIC_HOST: HOST };
  await app.fetch(new Request(`${ORIGIN}/health`), env);
  const afterCold = queries;
  await app.fetch(new Request(`${ORIGIN}/health`), env);
  expect(queries).toBe(afterCold); // Warm /health must execute 0 D1 queries
});

test("astral-cortex-worker: related records and topics are shown, unchanged settings write nothing, and the day's write limit holds", async () => {
  const db = makeMemoryD1();
  const env: Env = { DB: db, CORTEX_TOKEN: TOKEN, CORTEX_PUBLIC_HOST: HOST };
  const headers = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", Host: HOST };
  const post = (path: string, body: object) =>
    app.fetch(new Request(`${ORIGIN}${path}`, { method: "POST", headers, body: JSON.stringify(body) }), env);
  const tool = async (name: string, args: object = {}) =>
    ((await (await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).json()) as any).result;
  const setRows = (rows: number) => db.prepare("UPDATE settings SET value = json_set(value, '$.rows', ?) WHERE key = 'writes'").bind(rows).run();
  const engram = (id: string, redacted = false) => ({
    engram_id: id, created_at: "2026-12-29T00:00:00Z", shelf: "kept", author_role: "self", source_platform: "claude", source_app: "claude-code",
    title: `Title ${id}`, content: `About ${id}`, project_slug: null, tags: [], redacted, private: false, sha256: id,
  });
  const learned = {
    related: JSON.stringify({ "e-1": ["e-2", "e-3", "e-gone"] }),
    topics: JSON.stringify([{ words: ["curing", "concrete"], engrams: [{ engram_id: "e-1", title: "Title e-1" }] }]),
  };
  expect((await post("/api/sync/push", { engrams: [engram("e-1"), engram("e-2"), engram("e-3", true)], settings: learned })).status).toBe(200);

  const got = JSON.parse((await tool("cortex_get_engram", { engram_id: "e-1" })).content[0].text);
  expect(got.related.map((r: any) => r.engram_id)).toEqual(["e-2"]); // the redacted and the missing one stay out
  expect(JSON.parse((await tool("cortex_get_engram", { engram_id: "e-2" })).content[0].text).related).toBeUndefined();
  expect(JSON.parse((await tool("cortex_spine_snapshot")).content[0].text).topics[0].words).toEqual(["curing", "concrete"]);

  // Every waiting note is marked as taken in one statement.
  await tool("cortex_save_research", { title: "First", content: "one" });
  await tool("cortex_save_research", { title: "Second", content: "two" });
  const outbox = async () => ((await (await app.fetch(new Request(`${ORIGIN}/api/sync/outbox`, { headers }), env)).json()) as any).items;
  const waiting = await outbox();
  expect(waiting.length).toBe(2);
  await post("/api/sync/outbox/ack", { ids: waiting.map((o: any) => o.id) });
  expect(await outbox()).toEqual([]);

  // The sync stops first. A note someone asks to save still goes in, until its own limit, and then says it was not saved.
  await setRows(15_000);
  expect((await post("/api/sync/push", { engrams: [engram("e-4")] })).status).toBe(429);
  expect((await tool("cortex_save_research", { title: "Third", content: "three" })).isError).toBe(false);
  await setRows(20_000);
  const refused = await tool("cortex_save_research", { title: "Fourth", content: "four" });
  expect(refused.isError).toBe(true);
  expect(refused.content[0].text).toContain("Not saved");
  expect((await outbox()).length).toBe(1);

  // The count cannot be set from outside, one push has a size limit, and a new day starts from nothing.
  await db.prepare("UPDATE settings SET value = json_set(value, '$.day', '2000-01-01') WHERE key = 'writes'").run();
  expect((await post("/api/sync/push", { settings: { writes: "nonsense", reading_off: "false" } })).status).toBe(200);
  expect(JSON.parse((await db.prepare("SELECT value FROM settings WHERE key = 'writes'").first<{ value: string }>())!.value).rows).toBeLessThan(5);
  expect((await post("/api/sync/push", { engrams: Array.from({ length: 51 }, (_, i) => engram(`x-${i}`)) })).status).toBe(413);
});

test("astral-cortex-worker: a push cannot store what may not leave the PC, whoever sends it", async () => {
  const db = makeMemoryD1();
  const env: Env = { DB: db, CORTEX_TOKEN: TOKEN, CORTEX_PUBLIC_HOST: HOST };
  const headers = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", Host: HOST };
  const push = async (body: object) =>
    (await (await app.fetch(new Request(`${ORIGIN}/api/sync/push`, { method: "POST", headers, body: JSON.stringify(body) }), env)).json()) as any;
  const engram = (id: string, more: object = {}) => ({
    engram_id: id, created_at: "2026-12-29T00:00:00Z", shelf: "kept", author_role: "self", source_platform: "claude", source_app: "claude-code",
    title: `zzleak ${id}`, content: `zzleak ${id}`, project_slug: null, tags: [], redacted: false, private: false, sha256: id, ...more,
  });
  const all = async (table: string) => JSON.stringify((await db.prepare(`SELECT * FROM ${table}`).all()).results);

  const answer = await push({
    engrams: [
      engram("e-other", { author_role: "other" }),
      engram("e-robot", { author_role: "robot" }),
      engram("e-none", { author_role: null }),
      engram("e-unmarked", { redacted: undefined }),
      engram("e-person", { tags: ["person:someone"] }),
      engram("e-people", { project_slug: "people" }),
      engram("e-ai", { author_role: "ai", title: "Mine", content: "Mine" }),
    ],
    folios: [{ project_slug: "people", title: "zzleak", status: "fresh", markdown: "zzleak", sha256: "f" }],
    digests: [{ name: "tool-friction.md", content: "zzleak", sha256: "t" }, { name: "handoff-pack.md", content: "Mine", sha256: "h" }],
    settings: { reading_off: "false", other_words: "zzleak" },
  });
  expect(answer.upserted).toEqual({ engrams: 1, folios: 0, digests: 0 });
  expect(answer.refused).toBe(9);
  for (const table of ["engrams", "engrams_fts", "folios", "digests", "settings"]) expect(await all(table)).not.toContain("zzleak");

  // A withdrawal blanks what is there, even when the sender still puts words in it.
  await push({ engrams: [engram("e-ai", { redacted: true, title: "zzleak", content: "zzleak", tags: ["zzleak"] })] });
  expect(await all("engrams")).not.toContain("zzleak");
  expect(await all("engrams_fts")).not.toContain("Mine");
});

// Every way into the database besides the PC's push: the two save tools, at both addresses of the MCP endpoint.
for (const path of ["/mcp", "/"]) {
  test(`astral-cortex-worker: the save tools at ${path} refuse what may not be in the cloud`, async () => {
    const db = makeMemoryD1();
    const env: Env = { DB: db, CORTEX_TOKEN: TOKEN, CORTEX_PUBLIC_HOST: HOST };
    const headers = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", Host: HOST };
    const post = async (at: string, body: object) => app.fetch(new Request(`${ORIGIN}${at}`, { method: "POST", headers, body: JSON.stringify(body) }), env);
    const save = async (name: string, args: object) =>
      ((await (await post(path, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { title: "zzleak title", content: "zzleak content", ...args } } })).json()) as any).result;
    const stored = async () => {
      const rows = [];
      for (const table of ["engrams", "engrams_fts", "sync_outbox"]) rows.push(...(await db.prepare(`SELECT * FROM ${table}`).all()).results);
      return JSON.stringify(rows);
    };

    for (const name of ["cortex_save_research", "cortex_propose_engram"]) {
      for (const args of [
        { author_role: "other" }, { author_role: "Self" }, { author_role: null }, { content: "password: Tr0ub4dor!" }, { redacted: true },
        { tags: ["person:someone"] }, { project_slug: "People" }, { content: "---\ntype: person\n---\nzzleak content" },
      ]) {
        const result = await save(name, args);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).not.toContain("zzleak");
      }
    }
    expect(await stored()).toBe("[]");

    // The PC's push is reached at its own address only.
    const row = { engram_id: "e-other", created_at: "2026-12-29T00:00:00Z", shelf: "kept", author_role: "other", source_platform: "claude", source_app: "claude-code", title: "zzleak", content: "zzleak", project_slug: null, tags: [], redacted: false, private: false, sha256: "x" };
    for (const at of ["/", "/mcp", "//api/sync/push", "/api/sync/push/", "/API/SYNC/PUSH"]) await post(at, { engrams: [row] });
    // A redacted row for a record that is not there keeps nothing the sender put in it.
    await post("/api/sync/push", { engrams: [{ ...row, redacted: true, author_role: "zzleak", source_app: "zzleak", source_platform: "zzleak", created_at: "zzleak", sha256: "zzleak" }] });
    expect(await stored()).not.toContain("zzleak");

    expect((await save("cortex_save_research", { title: "A plain note", content: "Cure the slab.", tags: ["site"] })).isError).toBe(false);
    expect(await stored()).toContain("A plain note");
  });
}

test("astral-cortex-worker: a folio needs every record it cites to be held, and digests need the rule's mark", async () => {
  const db = makeMemoryD1();
  const env: Env = { DB: db, CORTEX_TOKEN: TOKEN, CORTEX_PUBLIC_HOST: HOST };
  const headers = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", Host: HOST };
  const post = async (path: string, body: object) =>
    (await (await app.fetch(new Request(`${ORIGIN}${path}`, { method: "POST", headers, body: JSON.stringify(body) }), env)).json()) as any;
  const engram = (id: string, more: object = {}) => ({
    engram_id: id, created_at: "2026-12-29T00:00:00Z", shelf: "kept", author_role: "self", source_platform: "claude", source_app: "claude-code",
    title: `Title ${id}`, content: `About ${id}`, project_slug: null, tags: [], redacted: false, private: false, sha256: id, ...more,
  });
  const folio = (slug: string, markdown: string) => ({ project_slug: slug, title: slug, status: "fresh", markdown, sha256: slug });
  const names = async (table: string, column: string) => (await db.prepare(`SELECT ${column} AS n FROM ${table} ORDER BY 1`).all<{ n: string }>()).results.map((r) => r.n);

  await post("/api/sync/push", { engrams: [engram("eng_held")] });
  await post("/api/sync/push", {
    engrams: [engram("eng_new"), engram("eng_theirs", { author_role: "other", content: "zzleak the harbour crane was sold to a buyer in the north yesterday" })],
    folios: [
      folio("held", "- cable [^eng_held]"), folio("same-push", "- cable [^eng_new]"), folio("unknown", "- cable [^eng_held] [^eng_nowhere]"),
      folio("refused", "- cable [^eng_theirs]"), folio("uncited", "- zzleak no source"), folio("quoting", "- zzleak the harbour crane was sold to a buyer in the north yesterday [^eng_held]"),
    ],
  });
  expect(await names("folios", "project_slug")).toEqual(["held", "same-push"]);

  const digests = ["sessions-index.json", "project-activity.md", "handoff-pack.md", "workspace-index.md", "tool-friction.md"].map((name) => ({ name, content: "x", sha256: name }));
  await post("/api/sync/push", { digests });
  expect(await names("digests", "name")).toEqual([]);
  await post("/api/sync/push", { digests, rule: 1 });
  expect(await names("digests", "name")).toEqual(["project-activity.md", "sessions-index.json"]);

  // A note saved through the connector is stored, and handed to the PC, as by whoever it says it is.
  for (const [args, role] of [[{}, "self"], [{ author_role: "ai" }, "ai"]] as const) {
    await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "cortex_save_research", arguments: { title: `By ${role}`, content: "c", ...args } } });
    expect((await db.prepare("SELECT author_role FROM engrams WHERE title = ?").bind(`By ${role}`).first<{ author_role: string }>())!.author_role).toBe(role);
    const out = (await (await app.fetch(new Request(`${ORIGIN}/api/sync/outbox`, { headers }), env)).json()) as any;
    expect(JSON.parse(out.items.at(-1).payload_json).author_role).toBe(role);
  }
});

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

test("astral-cortex-worker: no read gives a record that is not the owner's or an AI's", async () => {
  const db = makeMemoryD1();
  const env: Env = { DB: db, CORTEX_TOKEN: TOKEN, CORTEX_PUBLIC_HOST: HOST };
  await stored(db, "eng_mine", "self", "cable mine");
  await stored(db, "eng_theirs", "other", "cable zzleak");
  await stored(db, "eng_odd", "robot", "cable zzleakodd");
  await db.prepare("INSERT INTO settings (key, value) VALUES ('related', ?)").bind(JSON.stringify({ eng_mine: ["eng_theirs", "eng_odd"] })).run();
  const seen = [
    await toolText(env, "cortex_search", { query: "cable" }),
    await toolText(env, "cortex_search", { query: "cable", mode: "full" }),
    await toolText(env, "cortex_get_engram", { engram_id: "eng_theirs" }),
    await toolText(env, "cortex_get_engram", { engram_id: "eng_mine" }),
    await toolText(env, "cortex_spine_snapshot"),
  ].join("\n");
  expect(seen).toContain("eng_mine");
  expect(seen).not.toContain("zzleak");
});

test("astral-cortex-worker: a folio or digest that the rule would refuse is blanked, dropped or not served", async () => {
  const db = makeMemoryD1();
  const env: Env = { DB: db, CORTEX_TOKEN: TOKEN, CORTEX_PUBLIC_HOST: HOST };
  await stored(db, "eng_mine", "self", "mine");
  await stored(db, "eng_theirs", "other", "theirs");
  const folio = (slug: string, markdown: string) => db.prepare("INSERT INTO folios (project_slug, title, status, markdown, sha256, updated_at) VALUES (?, ?, 'fresh', ?, 'h', 'now')").bind(slug, `zzleak ${slug}`, markdown).run();
  const digest = (name: string) => db.prepare("INSERT INTO digests (name, content, sha256, updated_at) VALUES (?, 'zzleak counts', 'h', '2026-01-01T00:00:00Z')").bind(name).run();
  await folio("cites-theirs", "zzleak [^eng_theirs]");
  await folio("cites-nothing", "zzleak");
  await folio("cites-unknown", "zzleak [^eng_nowhere]");
  await folio("fine", "good words [^eng_mine]");
  for (const name of ["tool-friction.md", "handoff-pack.md", "sessions-index.json"]) await digest(name);

  const before = [await toolText(env, "cortex_get_folio", { project_slug: "cites-theirs" }), await toolText(env, "cortex_get_folio", { project_slug: "cites-nothing" }),
    await toolText(env, "cortex_get_folio", { project_slug: "cites-unknown" }), await toolText(env, "cortex_spine_snapshot"), await toolText(env, "cortex_digests"),
    await toolText(env, "cortex_digests", { name: "tool-friction.md" }), await toolText(env, "cortex_digests", { name: "sessions-index.json" })].join("\n");
  expect(before).not.toContain("zzleak counts");
  expect(before).not.toMatch(/zzleak (cites|\[)/);
  expect(await toolText(env, "cortex_get_folio", { project_slug: "fine" })).toContain("good words");

  await call(env, "/api/sync/push", { folios: [{ project_slug: "cites-theirs", title: "", status: "withdrawn", markdown: "", sha256: "withdrawn" }, { project_slug: "never-there", title: "", status: "withdrawn", markdown: "", sha256: "withdrawn" }], digests: [{ name: "project-activity.md", content: "clean", sha256: "c" }], rule: 1 });
  const rows = async (sql: string) => JSON.stringify((await db.prepare(sql).all()).results);
  expect(await rows("SELECT title, markdown, status FROM folios WHERE project_slug = 'cites-theirs'")).toBe('[{"title":"","markdown":"","status":"withdrawn"}]');
  expect(await rows("SELECT * FROM folios WHERE project_slug = 'never-there'")).toBe("[]");
  expect(await rows("SELECT name FROM digests ORDER BY name")).toBe('[{"name":"project-activity.md"},{"name":"sessions-index.json"}]');
  expect(await toolText(env, "cortex_digests")).toContain("clean");
  expect((await call(env, "/health")).rule).toBe(1);
  expect((await call(env, "/api/sync/state")).rule).toBe(1);
});

test("astral-cortex-worker: private records are taken, keys are not stored or given, and doubt is refused", async () => {
  rule.privateStays = false;
  try {
  const db = makeMemoryD1();
  const env: Env = { DB: db, CORTEX_TOKEN: TOKEN, CORTEX_PUBLIC_HOST: HOST };
  const KEY = `${"gh" + "p_"}a1B2c3D4e5F6g7H8j9K0a1B2c3D4e5F6g7H8`;
  const engram = (id: string, content: string, more: object = {}) => ({
    engram_id: id, created_at: "2026-12-29T00:00:00Z", shelf: "kept", author_role: "self", source_platform: "claude", source_app: "claude-code",
    title: "cable", content, project_slug: null, tags: [], redacted: false, private: false, sha256: id, ...more,
  });
  const answer = await call(env, "/api/sync/push", { engrams: [engram("e-private", "cable #private", { private: true }), engram("e-key", `cable ${KEY}`), engram("e-doubt", "cable password: Tr0ub4dor!")] });
  expect(answer.upserted.engrams).toBe(2);
  const all = async () => JSON.stringify([(await db.prepare("SELECT * FROM engrams").all()).results, (await db.prepare("SELECT * FROM engrams_fts").all()).results, (await db.prepare("SELECT * FROM sync_outbox").all()).results]);
  expect(await all()).not.toContain(KEY.slice(0, 12));
  expect(await all()).not.toContain("Tr0ub4dor");

  expect(await toolText(env, "cortex_save_research", { title: "cable", content: `cable ${KEY}` })).toContain("engram_id");
  expect(await toolText(env, "cortex_save_research", { title: "cable", content: "cable password: Tr0ub4dor!" })).toContain("NOT_ALLOWED");
  expect(await all()).not.toContain(KEY.slice(0, 12));

  // A row an older build left with a key is not handed to an assistant with it.
  await stored(db, "eng_old", "self", `cable ${KEY}`);
  const given = (await toolText(env, "cortex_search", { query: "cable", mode: "full" })) + (await toolText(env, "cortex_get_engram", { engram_id: "eng_old" }));
  expect(given).toContain("eng_old");
  expect(given).not.toContain(KEY.slice(0, 12));
  } finally {
    rule.privateStays = PRIVATE_STAYS;
  }
});

test("astral-cortex-worker: the card of a heavy file is taken and given, another record by someone else is not", async () => {
  const db = makeMemoryD1();
  const env: Env = { DB: db, CORTEX_TOKEN: TOKEN, CORTEX_PUBLIC_HOST: HOST };
  const content = JSON.stringify({ artifact_type: "image", location: "ai-sessions/artifacts/site/plan.png", sha256: "a".repeat(64), summary: "cable plan" });
  const row = (id: string, more: object) => ({
    engram_id: id, created_at: "2026-12-29T00:00:00Z", shelf: "saved", author_role: "other", source_platform: "local", source_app: "astral-artifact",
    title: "cable", content, project_slug: "site", tags: ["layer:artifact"], redacted: false, private: false, sha256: id, ...more,
  });
  const answer = await call(env, "/api/sync/push", { engrams: [row("e-card", {}), row("e-theirs", { tags: [] }), row("e-words", { content: "cable zzleak" })] });
  expect(answer.upserted.engrams).toBe(1);
  // A row left by an older build that is not a card is not given either.
  await stored(db, "eng_theirs", "other", "cable zzleak");
  const given = (await toolText(env, "cortex_search", { query: "cable", mode: "full" })) + (await toolText(env, "cortex_get_engram", { engram_id: "e-card" })) + (await toolText(env, "cortex_get_engram", { engram_id: "eng_theirs" }));
  expect(given).toContain("plan.png");
  expect(given).not.toContain("zzleak");
});

test("astral-cortex-worker: nothing by others, private, redacted or about people is taken, pushed or saved", async () => {
  const db = makeMemoryD1();
  const env: Env = { DB: db, CORTEX_TOKEN: TOKEN, CORTEX_PUBLIC_HOST: HOST };
  const row = (id: string, shelf: string, more: object) => ({
    engram_id: id, created_at: "2026-12-29T00:00:00Z", shelf, author_role: "self", source_platform: "claude", source_app: "claude-code",
    title: "cable", content: "cable zzleak", project_slug: null, tags: [], redacted: false, sha256: id, private: false, ...more,
  });
  const card = JSON.stringify({ artifact_type: "doc", location: "ai-sessions/artifacts/a.md", sha256: "a".repeat(64), summary: "zzleak" });
  const rows = ["kept", "saved"].flatMap((shelf) => [
    row(`${shelf}-other`, shelf, { author_role: "other" }),
    row(`${shelf}-column`, shelf, { private: true }),
    row(`${shelf}-marked`, shelf, { content: "cable zzleak #private" }),
    row(`${shelf}-person`, shelf, { tags: ["person:zzleak"] }),
    row(`${shelf}-card`, shelf, { author_role: "other", tags: ["layer:artifact", "private"], content: card }),
  ]);
  rows.push(row("flagless", "kept", {}));
  delete (rows.at(-1) as { private?: boolean }).private;
  const answer = await call(env, "/api/sync/push", { engrams: rows, rule: 1 });
  expect(answer.upserted.engrams).toBe(0);
  expect(await toolText(env, "cortex_save_research", { title: "cable", content: "cable zzleak", private: true })).toContain("NOT_ALLOWED");
  expect(await toolText(env, "cortex_save_research", { title: "cable", content: "cable zzleak #private" })).toContain("NOT_ALLOWED");
  const all = JSON.stringify([(await db.prepare("SELECT * FROM engrams").all()).results, (await db.prepare("SELECT * FROM sync_outbox").all()).results]);
  expect(all).not.toContain("zzleak");
});

test("astral-cortex-worker: until the owner sets it up, and for a PC without the guard, nothing in the mirror changes", async () => {
  const db = makeMemoryD1();
  const env: Env = { DB: db, CORTEX_TOKEN: TOKEN, CORTEX_PUBLIC_HOST: HOST };
  // A mirror as the Worker before this one left it, with no grants table.
  await stored(db, "eng_old", "self", "cable");
  await db.prepare("INSERT INTO sync_outbox (op, idempotency_key, payload_json, created_at, pulled) VALUES ('save_research', 'k', '{}', 'now', 0)").run();
  await db.prepare("INSERT INTO digests (name, content, sha256, updated_at) VALUES ('tool-friction.md', 'x', 'h', 'now')").run();
  await db.prepare("DROP TABLE grants").run();
  const snapshot = async () => JSON.stringify(await Promise.all(["engrams", "engrams_fts", "folios", "digests", "settings", "sync_outbox"].map(async (t) => (await db.prepare(`SELECT * FROM ${t}`).all()).results)));
  const before = await snapshot();
  const send = (path: string, body: object, bearer = TOKEN) =>
    worker.fetch(new Request(`${ORIGIN}${path}`, { method: "POST", headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json", Host: HOST }, body: JSON.stringify(body) }), env);
  const row = { engram_id: "e-new", created_at: "2026-12-29T00:00:00Z", shelf: "kept", author_role: "self", source_platform: "claude", source_app: "claude-code", title: "new", content: "new", project_slug: null, tags: [], redacted: false, private: false, sha256: "n" };
  const gone = { ...row, engram_id: "eng_old", redacted: true };
  const old = { engrams: [row], folios: [], digests: [], settings: { reading_off: "false" }, sync_hash: "old", stats: {} };
  const guarded = { guard: 1, rule: 1, ...old };

  for (const body of [old, guarded, { engrams: [gone] }, { guard: 1, engrams: [gone] }]) expect((await send("/api/sync/push", body)).status).toBe(409);
  expect((await send("/api/sync/outbox/ack", { ids: [1] })).status).toBe(409);
  expect((await send("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "cortex_save_research", arguments: { title: "t", content: "c" } } })).status).toBe(401);
  expect(await grantFor(env)).toBeUndefined();
  expect(await snapshot()).toBe(before);

  // Set up. A PC build without the guard still changes nothing.
  await db.prepare("CREATE TABLE grants (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL, last_used INTEGER NOT NULL, revoked_at INTEGER)").run();
  for (const body of [old, { engrams: [gone] }]) expect((await send("/api/sync/push", body)).status).toBe(409);
  expect(await snapshot()).toBe(before);
  expect((await send("/api/sync/push", guarded)).status).toBe(200);
  expect(await snapshot()).not.toBe(before);
});

test("astral-cortex-worker: only a missing table is 'not set up'; any other database error is a 503 and nothing is written", async () => {
  const db = makeMemoryD1();
  const headers = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", Host: HOST };
  const ask = async (env: Env, path: string, body?: object) => {
    const r = await worker.fetch(new Request(`${ORIGIN}${path}`, { method: body ? "POST" : "GET", headers, ...(body ? { body: JSON.stringify(body) } : {}) }), env);
    return [r.status, ((await r.json()) as any).error];
  };
  const calls: Array<[string, object?]> = [["/api/grants"], ["/api/grants/revoke", { all: true }], ["/api/sync/outbox/ack", { ids: [1] }], ["/api/sync/push", { guard: 1, settings: { reading_off: "true" } }]];
  const broken: D1Database = { ...db, prepare: (q: string) => (q.includes("grants") ? ({ bind: () => broken.prepare(q), first: async () => { throw new Error("D1_ERROR: Network connection lost"); }, all: async () => { throw new Error("D1_ERROR: Network connection lost"); }, run: async () => { throw new Error("D1_ERROR: Network connection lost"); } } as any) : db.prepare(q)) };
  for (const [path, body] of calls) expect(await ask({ DB: broken, CORTEX_TOKEN: TOKEN, CORTEX_PUBLIC_HOST: HOST }, path, body)).toEqual([503, "DATABASE_ERROR"]);
  await db.prepare("DROP TABLE grants").run();
  for (const [path, body] of calls) expect(await ask({ DB: db, CORTEX_TOKEN: TOKEN, CORTEX_PUBLIC_HOST: HOST }, path, body)).toEqual([409, "NOT_SET_UP"]);
  expect((await db.prepare("SELECT COUNT(*) AS n FROM settings").first<{ n: number }>())!.n).toBe(0);
});

test("astral-cortex-worker: a folio's title is cleaned of keys like its text", async () => {
  const db = makeMemoryD1();
  const env: Env = { DB: db, CORTEX_TOKEN: TOKEN, CORTEX_PUBLIC_HOST: HOST };
  const KEY = `${"gh" + "p_"}a1B2c3D4e5F6g7H8j9K0a1B2c3D4e5F6g7H8`;
  await stored(db, "eng_mine", "self", "mine");
  await call(env, "/api/sync/push", { folios: [{ project_slug: "site", title: `Plan ${KEY}`, status: "fresh", markdown: "good words [^eng_mine]", sha256: "f" }] });
  const row = await db.prepare("SELECT title FROM folios WHERE project_slug = 'site'").first<{ title: string }>();
  expect(row?.title).toContain("Plan");
  expect(row?.title).not.toContain(KEY.slice(0, 12));
});

// ---- Access grants: each connected app has its own, and the owner can end any of them ----

const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const VERIFIER = "v".repeat(64);

async function form(env: Env, path: string, fields: Record<string, string>) {
  return worker.fetch(new Request(`${ORIGIN}${path}`, { method: "POST", headers: { Host: HOST, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() }), env);
}

/** Registers an app and asks the owner to approve it, with whatever sign-in is given. */
async function ask(env: Env, name: string, signIn: Record<string, string>) {
  const registered = await (await worker.fetch(new Request(`${ORIGIN}/register`, { method: "POST", headers: { Host: HOST, "Content-Type": "application/json" }, body: JSON.stringify({ client_name: name, redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }) }), env)).json() as any;
  const answer = await form(env, "/authorize", {
    client_id: registered.client_id, redirect_uri: REDIRECT, response_type: "code", state: "s", code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(VERIFIER).digest("base64url"), action: "approve", ...signIn,
  });
  const code = new URL(answer.headers.get("location") ?? "https://none.test/").searchParams.get("code");
  return { client: registered.client_id as string, code };
}

async function connect(env: Env, name: string) {
  const { client, code } = await ask(env, name, { key: TOKEN });
  const exchange = () => form(env, "/token", { grant_type: "authorization_code", code: code!, code_verifier: VERIFIER, client_id: client, redirect_uri: REDIRECT });
  const tokens = await (await exchange()).json() as any;
  return {
    client, exchange, access: tokens.access_token as string, refresh: tokens.refresh_token as string,
    renew: async (token = tokens.refresh_token) => form(env, "/token", { grant_type: "refresh_token", refresh_token: token, client_id: client }),
  };
}

const mcp = (env: Env, bearer: string, path = "/mcp") =>
  worker.fetch(new Request(`${ORIGIN}${path}`, { method: "POST", headers: { Host: HOST, Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }), env);
const owner = (env: Env, path: string, body?: object, key = TOKEN) =>
  worker.fetch(new Request(`${ORIGIN}${path}`, { method: body ? "POST" : "GET", headers: { Host: HOST, Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }), env);
const freshEnv = (): Env => ({ DB: makeMemoryD1(), CORTEX_TOKEN: TOKEN, CORTEX_PUBLIC_HOST: HOST });

test("grants: the long-lived token no longer opens /mcp, and still syncs", async () => {
  const env = freshEnv();
  for (const path of ["/mcp", "/"]) expect((await mcp(env, TOKEN, path)).status).toBe(401);
  expect((await owner(env, "/api/sync/state")).status).toBe(200);
});

test("grants: no app is approved without the owner's own sign-in", async () => {
  const env = freshEnv();
  for (const signIn of [{}, { key: "" }, { key: "x".repeat(32) }, { action: "check" }]) expect((await ask(env, "Stranger", signIn)).code).toBeNull();
  expect((await (await owner(env, "/api/grants")).json() as any).grants).toEqual([]);
});

test("grants: each app has its own, listed with name and dates, only to the owner", async () => {
  const env = freshEnv();
  const phone = await connect(env, "Phone assistant");
  await connect(env, "Laptop app");
  expect((await mcp(env, phone.access)).status).toBe(200);
  const { grants } = await (await owner(env, "/api/grants")).json() as any;
  expect(grants.map((g: any) => g.name).sort()).toEqual(["Laptop app", "Phone assistant"]);
  for (const g of grants) expect([typeof g.id, typeof g.created_at, typeof g.last_used, g.revoked_at]).toEqual(["string", "string", "string", null]);
  expect((await owner(env, "/api/grants", undefined, phone.access)).status).toBe(401);
  expect((await owner(env, "/api/grants/revoke", { all: true }, phone.access)).status).toBe(401);
  // A code is good for one grant.
  expect((await phone.exchange()).status).toBe(400);
});

test("grants: revoking one, or all, ends access and refresh at once", async () => {
  const env = freshEnv();
  const [a, b, c] = [await connect(env, "A"), await connect(env, "B"), await connect(env, "C")];
  const idOf = async (name: string) => (await (await owner(env, "/api/grants")).json() as any).grants.find((g: any) => g.name === name).id;
  const renewed = await (await a.renew()).json() as any;
  expect((await owner(env, "/api/grants/revoke", { id: await idOf("A") })).status).toBe(200);
  for (const token of [a.access, renewed.access_token]) expect((await mcp(env, token)).status).toBe(401);
  for (const token of [a.refresh, renewed.refresh_token]) expect((await a.renew(token)).status).toBe(400);
  expect((await mcp(env, b.access)).status).toBe(200);

  expect(((await (await owner(env, "/api/grants/revoke", { all: true })).json()) as any).revoked).toBe(2);
  for (const app of [b, c]) {
    expect((await mcp(env, app.access)).status).toBe(401);
    expect((await app.renew()).status).toBe(400);
  }
});

test("grants: thirty days without use end it, and use keeps it", async () => {
  const env = freshEnv();
  const start = Date.now();
  const days = (n: number) => setSystemTime(new Date(start + n * 86_400_000));
  try {
    const app = await connect(env, "App");
    days(29);
    const once = await (await app.renew()).json() as any;
    days(57);
    const twice = await (await app.renew(once.refresh_token)).json() as any;
    expect((await mcp(env, twice.access_token)).status).toBe(200);
    days(88);
    expect((await app.renew(twice.refresh_token)).status).toBe(400);
    expect((await mcp(env, twice.access_token)).status).toBe(401);
  } finally {
    setSystemTime();
  }
});
