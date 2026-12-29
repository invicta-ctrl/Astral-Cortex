import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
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

const HOST = "astral-cortex.example.test";
const ORIGIN = `https://${HOST}`;

test("astral-cortex-worker: MCP handshake, save_research -> outbox, FTS5 search, digests, and fail-closed reading_off", async () => {
  const env: Env = { DB: makeMemoryD1(), CORTEX_TOKEN: TOKEN, CORTEX_PUBLIC_HOST: HOST };
  const auth = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", Host: HOST };

  const rpc = async (method: string, params: object = {}) =>
    (await (await worker.fetch(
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
  expect(search.result.content[0].text).toContain("[REDACTED]");

  // Outbox contains 1 item ready for PC pull
  const out = await (await worker.fetch(new Request(`${ORIGIN}/api/sync/outbox`, { headers: auth }), env)).json() as any;
  expect(out.items.length).toBe(1);

  // Push reading_off=true -> cortex_search fails closed
  await worker.fetch(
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
  await worker.fetch(new Request(`${ORIGIN}/health`), env);
  const afterCold = queries;
  await worker.fetch(new Request(`${ORIGIN}/health`), env);
  expect(queries).toBe(afterCold); // Warm /health must execute 0 D1 queries
});

test("astral-cortex-worker: related records and topics are shown, unchanged settings write nothing, and the day's write limit holds", async () => {
  const db = makeMemoryD1();
  const env: Env = { DB: db, CORTEX_TOKEN: TOKEN, CORTEX_PUBLIC_HOST: HOST };
  const headers = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", Host: HOST };
  const post = (path: string, body: object) =>
    worker.fetch(new Request(`${ORIGIN}${path}`, { method: "POST", headers, body: JSON.stringify(body) }), env);
  const tool = async (name: string, args: object = {}) =>
    ((await (await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).json()) as any).result;
  const setRows = (rows: number) => db.prepare("UPDATE settings SET value = json_set(value, '$.rows', ?) WHERE key = 'writes'").bind(rows).run();
  const engram = (id: string, redacted = false) => ({
    engram_id: id, created_at: "2026-12-29T00:00:00Z", shelf: "kept", author_role: "self", source_platform: "claude", source_app: "claude-code",
    title: `Title ${id}`, content: `About ${id}`, project_slug: null, tags: [], redacted, sha256: id,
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
  const outbox = async () => ((await (await worker.fetch(new Request(`${ORIGIN}/api/sync/outbox`, { headers }), env)).json()) as any).items;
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
