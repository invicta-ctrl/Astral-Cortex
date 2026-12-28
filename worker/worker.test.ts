import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import worker, { type D1Database, type D1PreparedStatement, type Env } from "./src/index";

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
