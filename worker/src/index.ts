// Astral Cortex Always-On Cloudflare Worker (D1 FTS5 Memory Mirror + Bidirectional Outbox Sync + Fail-Closed Kill Switches)
import { createHash } from "node:crypto";
import { DIGEST_NAMES, RULE, aboutPeople, heavy, quoted, refusalOf, withdrawal } from "../../src/sync/outbound";
import { removeSecrets, withoutSecrets } from "../../src/secrets";
import { d1Grants } from "./grants";
import { createWorkerOAuth, timingSafeSame } from "./oauth";

export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta?: { rows_read?: number; rows_written?: number };
}
export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run(): Promise<D1Result>;
}
export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
}

export interface Env {
  DB: D1Database;
  CORTEX_TOKEN: string;
  CORTEX_PUBLIC_HOST?: string;
  CORTEX_GITHUB_CLIENT_ID?: string;
  CORTEX_GITHUB_USER_ID?: string;
}

const MCP_CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id",
};

const scrub = (text: string): string => removeSecrets(String(text ?? "")).text;

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

const TOOLS = [
  {
    name: "cortex_search",
    description: "Search synced Astral Cortex memory (kept Engrams + recent scrubbed session summaries) via D1 FTS5. Works 24/7 even when PC is off.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        shelf: { type: "string", enum: ["kept", "saved", "all"], default: "all" },
        project_slug: { type: "string" },
        tag: { type: "string" },
        source_app: { type: "string" },
        mode: { type: "string", enum: ["compact", "full"], default: "compact" },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 10 },
      },
      required: ["query"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "cortex_get_engram",
    description: "Fetch a full Engram by engram_id from the synced cloud mirror, with the records about the same thing or often used with it.",
    inputSchema: {
      type: "object",
      properties: { engram_id: { type: "string" } },
      required: ["engram_id"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "cortex_get_folio",
    description: "Read a project's Living Folio markdown by project_slug.",
    inputSchema: {
      type: "object",
      properties: { project_slug: { type: "string" } },
      required: ["project_slug"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "cortex_spine_snapshot",
    description: "Return kept Engrams, Living Folios and the topics found in the kept Engrams, for overview or Memoria 3D Neural Spine.",
    inputSchema: {
      type: "object",
      properties: {
        project_slug: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "cortex_digests",
    description: "Read the latest zero-LLM deterministic rollups (sessions-index.json, project-activity.md, tool-friction.md).",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string", description: "Optional digest filename; omit to list all" } },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "cortex_save_research",
    description: "Save a kept research note/decision directly to Astral Cortex Cloud; automatically synced into your PC's cryptographic ledger when online.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        content: { type: "string" },
        project_slug: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["title", "content"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "cortex_propose_engram",
    description: "Queue a saved note/memory from web or phone into Astral Cortex Cloud; synced into your local PC ledger when online.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        content: { type: "string" },
        project_slug: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["title", "content"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
];

function jsonRpc(id: unknown, result: unknown) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    status: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...MCP_CORS },
  });
}

function jsonRpcError(id: unknown, code: number, message: string) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), {
    status: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...MCP_CORS },
  });
}

/** What an assistant is given: rows an older build stored may still hold a key, so it is taken out on the way out too. */
function textResult(text: string, isError = false) {
  return { content: [{ type: "text", text: scrub(text) }], isError };
}

function ftsQuery(raw: string): string {
  const terms = (raw.toLowerCase().match(/[a-z0-9_-]+/g) ?? []).filter((w) => w.length > 1).slice(0, 10);
  return terms.map((t) => `"${t.replace(/"/g, "")}"*`).join(" AND ");
}

async function getFlag(db: D1Database, key: string): Promise<boolean> {
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  return row?.value === "true";
}

// ---- the day's write limit ----
// D1's free plan allows 100,000 written rows a day for the whole account, and past that every database on it stops until
// 00:00 UTC. This Worker stops well before, and what is left waits for the next day.
const MAX_DAILY_WRITES = 15_000;
/** A note someone asks to save may still go in after the PC's sync has used its share. */
const MAX_DAILY_WRITES_WITH_NOTES = 20_000;
const MAX_ROWS_PER_PUSH = 50;
const today = () => new Date().toISOString().slice(0, 10);

function parsed<T>(value: string | undefined, fallback: T): T {
  if (!value) return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

async function writtenToday(db: D1Database): Promise<number> {
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'writes'").first<{ value: string }>();
  const used = parsed(row?.value, { day: "", rows: 0 });
  return used.day === today() ? used.rows : 0;
}

/** Runs the statements and adds the rows D1 says they wrote to the day's count. */
async function write(db: D1Database, stmts: D1PreparedStatement[]): Promise<void> {
  if (!stmts.length) return;
  const results = await db.batch(stmts);
  const rows = results.reduce((sum, r) => sum + (r.meta?.rows_written ?? 1), 1); // and one for the count itself
  await db.prepare(
    "INSERT INTO settings (key, value) VALUES ('writes', json_object('day', ?1, 'rows', ?2)) ON CONFLICT(key) DO UPDATE SET value = " +
      "json_object('day', ?1, 'rows', ?2 + CASE WHEN json_extract(value, '$.day') = ?1 THEN json_extract(value, '$.rows') ELSE 0 END)",
  ).bind(today(), rows).run()
    .catch(() => undefined); // what was asked for is already saved, and must not be reported as lost
}

/** A setting that already has this value costs no write. */
const setSetting = (db: D1Database, key: string, value: string) =>
  db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE settings.value IS NOT excluded.value")
    .bind(key, value);

/** Asked by every read of records: an older build may have sent more than this. */
/** The owner's and AI records, and the cards of heavy files. `of` is the table's alias with its dot. */
const served = (of = "") => `(${of}author_role IN ('self', 'ai') OR (${of}author_role = 'other' AND instr(${of}tags_json, '"layer:artifact"') > 0))`;

/** What the PC worked out by counting: which records belong together. One row, kept in memory between requests. */
let relatedCache: { at: number; ids: Record<string, string[]> } | null = null;

async function getRelated(db: D1Database, engramId: string) {
  const now = Date.now();
  if (!relatedCache || now - relatedCache.at >= CORTEX_CACHE_TTL_MS) {
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'related'").first<{ value: string }>();
    relatedCache = { at: now, ids: parsed(row?.value, {}) };
  }
  const ids = relatedCache.ids[engramId] ?? [];
  if (!ids.length) return [];
  // Read by their keys, so a record that was redacted since is left out.
  const rows = await db.prepare(`SELECT engram_id, title, created_at FROM engrams WHERE engram_id IN (${ids.map(() => "?").join(", ")}) AND redacted = 0 AND ${served()}`)
    .bind(...ids).all<{ engram_id: string; title: string; created_at: string }>();
  return rows.results.sort((a, b) => ids.indexOf(a.engram_id) - ids.indexOf(b.engram_id));
}

/** A folio is served only while every record it cites is here and is the owner's or an AI's. */
async function servable(db: D1Database, markdown: string): Promise<boolean> {
  const cited = [...new Set(markdown.match(/eng_\w+/g) ?? [])];
  if (!cited.length) return false;
  const held = await db.prepare(`SELECT COUNT(*) AS n FROM engrams WHERE engram_id IN (SELECT value FROM json_each(?)) AND redacted = 0 AND ${served()}`)
    .bind(JSON.stringify(cited)).first<{ n: number }>();
  return held?.n === cited.length;
}

/** The listed digests written since the PC first sent them under the rule. An older copy counted records that stay. */
async function servableDigests(db: D1Database) {
  const since = await db.prepare("SELECT value FROM settings WHERE key = 'rule_since'").first<{ value: string }>();
  if (!since) return [];
  const rows = await db.prepare(`SELECT name, content, updated_at FROM digests WHERE name IN (${DIGEST_NAMES.map(() => "?").join(", ")}) AND updated_at >= ? ORDER BY name`)
    .bind(...DIGEST_NAMES, since.value).all<{ name: string; content: string; updated_at: string }>();
  return rows.results;
}

type CortexHealthStats = { engrams_kept: number; engrams_saved: number; folios: number; digests: number };
let cortexStatsCache: { at: number; stats: CortexHealthStats } | null = null;
const CORTEX_CACHE_TTL_MS = 5 * 60_000;

async function getCachedCortexStats(db: D1Database): Promise<CortexHealthStats> {
  const now = Date.now();
  if (cortexStatsCache && now - cortexStatsCache.at < CORTEX_CACHE_TTL_MS) return cortexStatsCache.stats;
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'health_stats'").first<{ value: string }>().catch(() => null);
  let stats: CortexHealthStats = { engrams_kept: 0, engrams_saved: 0, folios: 0, digests: 0 };
  if (row?.value) {
    try { stats = JSON.parse(row.value) as CortexHealthStats; } catch { /* fallback */ }
  }
  cortexStatsCache = { at: now, stats };
  return stats;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const token = (env.CORTEX_TOKEN ?? "").trim();
    if (token.length < 32) return new Response("Cortex Worker misconfigured: CORTEX_TOKEN required", { status: 500 });

    const ghClient = (env.CORTEX_GITHUB_CLIENT_ID ?? "").trim();
    const ghUser = Number((env.CORTEX_GITHUB_USER_ID ?? "").trim());
    const github = ghClient && Number.isFinite(ghUser) && ghUser > 0
      ? { clientId: ghClient, userId: ghUser }
      : undefined;
    const publicHost = env.CORTEX_PUBLIC_HOST || new URL(request.url).host;
    const oauth = createWorkerOAuth({
      token,
      publicHost,
      resourceName: "Astral Cortex",
      keyPrefix: "astral-cortex",
      tokenLabel: "ASTRAL_CORTEX_TOKEN",
      github,
      grants: d1Grants(env.DB),
    });

    const { pathname } = new URL(request.url);
    if (pathname === "/health") {
      // Zero COUNT(*) table scans: reads 1 cached settings row on cold start, 0 D1 rows when warm.
      const stats = await getCachedCortexStats(env.DB);
      return Response.json({
        status: "ok",
        name: "astral-cortex",
        mode: "cloudflare-worker",
        rule: RULE,
        engrams_kept: stats.engrams_kept,
        engrams_saved: stats.engrams_saved,
        folios: stats.folios,
        digests: stats.digests,
      });
    }

    const oauthResp = oauth.handle(request);
    if (oauthResp) return oauthResp;

    // ---- PC <-> Cloud Bidirectional Sync API (strictly CORTEX_TOKEN Bearer) ----
    if (pathname.startsWith("/api/sync/") || pathname === "/api/grants" || pathname === "/api/grants/revoke") {
      const sent = /^Bearer +(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
      if (!sent || !timingSafeSame(sent, token)) return new Response("Unauthorized", { status: 401 });

      // The mirror changes only once its owner has set it up (schema.sql adds the grants table): until then a push or an
      // acknowledgement is refused and nothing is written.
      // Only a missing table means that. Any other failure of the database is said to be one, and nothing goes on.
      const closed = () => env.DB.prepare("SELECT 1 FROM grants LIMIT 1").first().then(() => null, (err: unknown) =>
        /no such table/i.test(String((err as Error)?.message))
          ? Response.json({ error: "NOT_SET_UP", message: "The grants table is missing: apply schema.sql. Nothing was changed." }, { status: 409 })
          : Response.json({ error: "DATABASE_ERROR", message: "The database did not answer. Nothing was changed." }, { status: 503 }));
      if (pathname === "/api/grants" || pathname === "/api/grants/revoke") {
        const no = await closed();
        if (no) return no;
      }

      // The apps and devices that may read the mirror, and ending one or all of them.
      if (pathname === "/api/grants" && request.method === "GET") return Response.json({ grants: await d1Grants(env.DB).list() });
      if (pathname === "/api/grants/revoke" && request.method === "POST") {
        const { id, all } = (await request.json()) as { id?: unknown; all?: unknown };
        if (all !== true && typeof id !== "string") return Response.json({ error: "NAME_ONE_OR_ALL" }, { status: 400 });
        return Response.json({ ok: true, revoked: await d1Grants(env.DB).revoke(all === true ? null : String(id), Math.floor(Date.now() / 1000)) });
      }

      if (pathname === "/api/sync/outbox" && request.method === "GET") {
        const rows = await env.DB
          .prepare("SELECT id, op, idempotency_key, payload_json, created_at FROM sync_outbox WHERE pulled = 0 ORDER BY id ASC LIMIT 100")
          .all<{ id: number; op: string; idempotency_key: string; payload_json: string; created_at: string }>();
        // An item written before it carried its author is given the one stored with the note.
        for (const item of rows.results) {
          const payload = parsed<Record<string, unknown>>(item.payload_json, {});
          if (payload.author_role !== undefined) continue;
          const note = await env.DB
            .prepare("SELECT author_role FROM engrams WHERE shelf = ? AND created_at = ? AND source_app = 'astral-cortex-cloud' AND title = ? AND content = ?")
            .bind(String(payload.shelf), item.created_at, String(payload.title), String(payload.content))
            .first<{ author_role: string }>();
          if (note) item.payload_json = JSON.stringify({ ...payload, author_role: note.author_role });
        }
        return Response.json({ items: rows.results });
      }
      if (pathname === "/api/sync/outbox/ack" && request.method === "POST") {
        const no = await closed();
        if (no) return no;
        const { ids } = (await request.json()) as { ids?: number[] };
        const clean = (ids ?? []).filter((n) => Number.isInteger(n) && n > 0);
        if (clean.length) {
          await write(env.DB, [
            env.DB.prepare("UPDATE sync_outbox SET pulled = 1 WHERE pulled = 0 AND id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(clean)),
          ]);
        }
        return Response.json({ ok: true, acked: clean.length });
      }
      if (pathname === "/api/sync/state" && request.method === "GET") {
        const hashRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'sync_hash'").first<{ value: string }>().catch(() => null);
        const stats = await getCachedCortexStats(env.DB);
        return Response.json({ sync_hash: hashRow?.value ?? "", stats, rule: RULE });
      }
      if (pathname === "/api/sync/manifest" && request.method === "GET") {
        const eng = await env.DB.prepare("SELECT engram_id, sha256 FROM engrams").all<{ engram_id: string; sha256: string }>();
        const fol = await env.DB.prepare("SELECT project_slug, sha256 FROM folios").all<{ project_slug: string; sha256: string }>();
        const dig = await env.DB.prepare("SELECT name, sha256 FROM digests").all<{ name: string; sha256: string }>();
        return Response.json({
          engrams: Object.fromEntries(eng.results.map((r) => [r.engram_id, r.sha256])),
          folios: Object.fromEntries(fol.results.map((r) => [r.project_slug, r.sha256])),
          digests: Object.fromEntries(dig.results.map((r) => [r.name, r.sha256])),
        });
      }
      if (pathname === "/api/sync/push" && request.method === "POST") {
        const body = (await request.json()) as {
          engrams?: Array<{
            engram_id: string; created_at: string; shelf: string; author_role: string;
            source_platform: string; source_app: string; title: string; content: string;
            project_slug: string | null; tags: string[]; redacted?: boolean; private?: boolean; sha256: string;
          }>;
          folios?: Array<{ project_slug: string; title: string; status: string; markdown: string; sha256: string }>;
          digests?: Array<{ name: string; content: string; sha256: string }>;
          settings?: Record<string, string>;
          sync_hash?: string;
          stats?: CortexHealthStats;
          rule?: number;
          guard?: number;
        };
        const no = await closed();
        if (no) return no;
        // A build from before the guard sends folios, settings and counts that nothing here can check: it changes nothing.
        if (body.guard !== RULE) return Response.json({ error: "OLD_BUILD", message: "Update Cortex on the PC. Nothing was changed." }, { status: 409 });
        if ((body.engrams?.length ?? 0) > MAX_ROWS_PER_PUSH) {
          return Response.json({ error: "TOO_MANY", message: `Send at most ${MAX_ROWS_PER_PUSH} at a time.` }, { status: 413 });
        }
        if ((await writtenToday(env.DB)) >= MAX_DAILY_WRITES) {
          return Response.json({ error: "DAILY_WRITE_LIMIT", message: "Today's write limit is reached. The rest can go after 00:00 UTC." }, { status: 429 });
        }
        const nowIso = new Date().toISOString();
        const stmts: D1PreparedStatement[] = [];
        // The PC's own rule, applied again to whatever arrives. A redacted row only ever blanks: nothing but its ID is kept.
        const engrams = (body.engrams ?? []).flatMap((e) => {
          if (e.redacted === true) return [withdrawal(String(e.engram_id))];
          return refusalOf(e) ? [] : [e];
        });
        // A folio goes in only if every record it cites is held here as allowed or arrives with it: an ID that is not known
        // cannot be told from a refused one. Nor may it repeat a row refused in this very push.
        const arriving = new Set(engrams.filter((e) => !e.redacted).map((e) => e.engram_id));
        const turnedAway = (body.engrams ?? []).filter((e) => e.redacted === true || !arriving.has(e.engram_id));
        const folios: NonNullable<typeof body.folios> = [];
        // A folio sent as withdrawn blanks the copy that is there, and makes none.
        const offered = (body.folios ?? []).filter((f) => f.sha256 !== "withdrawn");
        for (const f of body.folios ?? []) {
          if (f.sha256 === "withdrawn") {
            stmts.push(env.DB.prepare("UPDATE folios SET title = '', markdown = '', status = 'withdrawn', sha256 = 'withdrawn', updated_at = ? WHERE project_slug = ?").bind(nowIso, String(f.project_slug)));
          }
        }
        for (const f of offered) {
          const markdown = String(f.markdown);
          if (heavy(markdown)) continue;
          const cited = [...new Set(markdown.match(/eng_\w+/g) ?? [])];
          if (removeSecrets(`${f.title}\n${markdown}`).unsure.length) continue;
          if (!cited.length || aboutPeople(String(f.project_slug)) || turnedAway.some((e) => cited.includes(e.engram_id))) continue;
          const held = await env.DB
            .prepare(`SELECT engram_id FROM engrams WHERE engram_id IN (SELECT value FROM json_each(?)) AND redacted = 0 AND ${served()}`)
            .bind(JSON.stringify(cited)).all<{ engram_id: string }>();
          const known = new Set([...arriving, ...held.results.map((r) => r.engram_id)]);
          if (!cited.every((id) => known.has(id))) continue;
          const lines = markdown.replace(/\[\^eng_\w+\]/g, "").split("\n").map((text) => ({ text, written: "9999" }));
          if (quoted(lines, turnedAway.map((e) => ({ text: `${e.title ?? ""}\n${e.content ?? ""}`, created_at: "" }))).size) continue;
          folios.push(f);
        }
        const digests = body.rule === RULE ? (body.digests ?? []).filter((d) => DIGEST_NAMES.includes(d.name)) : [];
        const settings = Object.entries(body.settings ?? {}).filter(([k]) => ["reading_off", "writing_off", "related", "topics"].includes(k));
        const refused = (body.engrams?.length ?? 0) - engrams.length + offered.length - folios.length + (body.digests?.length ?? 0) - digests.length;
        for (const e of engrams) {
          const tags = withoutSecrets(e.tags ?? []);
          const tagsJson = JSON.stringify(tags);
          const tagsFlat = tags.join(" ");
          // O(1) FTS5 delete via rowid (NEVER WHERE engram_id = ? on UNINDEXED column, which causes O(N^2) table scans!)
          stmts.push(env.DB.prepare("DELETE FROM engrams_fts WHERE rowid = (SELECT rowid FROM engrams WHERE engram_id = ?)").bind(e.engram_id));
          stmts.push(
            env.DB.prepare(
              "INSERT INTO engrams (engram_id, created_at, shelf, author_role, source_platform, source_app, title, content, project_slug, tags_json, redacted, sha256, updated_at) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
                "ON CONFLICT(engram_id) DO UPDATE SET shelf=excluded.shelf, title=excluded.title, content=excluded.content, project_slug=excluded.project_slug, tags_json=excluded.tags_json, redacted=excluded.redacted, sha256=excluded.sha256, updated_at=excluded.updated_at",
            ).bind(
              e.engram_id, e.created_at, e.shelf, e.author_role, e.source_platform, e.source_app,
              scrub(e.title), scrub(e.content), e.project_slug ?? null, tagsJson, e.redacted ? 1 : 0, e.sha256, nowIso,
            ),
          );
          if (!e.redacted) {
            stmts.push(
              env.DB.prepare("INSERT INTO engrams_fts (rowid, engram_id, title, content, tags) SELECT rowid, engram_id, title, content, ? FROM engrams WHERE engram_id = ?")
                .bind(tagsFlat, e.engram_id),
            );
          }
        }
        for (const f of folios) {
          stmts.push(
            env.DB.prepare(
              "INSERT INTO folios (project_slug, title, status, markdown, sha256, updated_at) VALUES (?, ?, ?, ?, ?, ?) " +
                "ON CONFLICT(project_slug) DO UPDATE SET title=excluded.title, status=excluded.status, markdown=excluded.markdown, sha256=excluded.sha256, updated_at=excluded.updated_at",
            ).bind(f.project_slug, scrub(f.title), f.status, scrub(f.markdown), f.sha256, nowIso),
          );
        }
        if (body.rule === RULE) {
          // Only listed digests stay, and only those written from here on are served.
          stmts.push(env.DB.prepare(`DELETE FROM digests WHERE name NOT IN (${DIGEST_NAMES.map(() => "?").join(", ")})`).bind(...DIGEST_NAMES));
          stmts.push(env.DB.prepare("INSERT INTO settings (key, value) VALUES ('rule_since', ?) ON CONFLICT(key) DO NOTHING").bind(nowIso));
        }
        for (const d of digests) {
          stmts.push(
            env.DB.prepare(
              "INSERT INTO digests (name, content, sha256, updated_at) VALUES (?, ?, ?, ?) " +
                "ON CONFLICT(name) DO UPDATE SET content=excluded.content, sha256=excluded.sha256, updated_at=excluded.updated_at",
            ).bind(d.name, scrub(d.content), d.sha256, nowIso),
          );
        }
        for (const [k, v] of settings) stmts.push(setSetting(env.DB, k, scrub(String(v))));
        if (typeof body.sync_hash === "string") stmts.push(setSetting(env.DB, "sync_hash", body.sync_hash));
        if (body.stats) {
          stmts.push(setSetting(env.DB, "health_stats", JSON.stringify(body.stats)));
          cortexStatsCache = { at: Date.now(), stats: body.stats };
        }
        await write(env.DB, stmts);
        relatedCache = null;
        return Response.json({
          ok: true,
          upserted: {
            engrams: engrams.length,
            folios: folios.length,
            digests: digests.length,
          },
          refused,
        });
      }
      return new Response("Not found", { status: 404 });
    }

    // ---- MCP Endpoint (Always-On: accepts both /mcp and bare root /) ----
    if (pathname !== "/mcp" && pathname !== "/") return new Response("Not found", { status: 404 });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: MCP_CORS });

    const denied = await oauth.guard(request);
    if (denied) return denied;
    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405, headers: { Allow: "POST, OPTIONS", ...MCP_CORS } });
    }

    let body: { id?: unknown; method?: string; params?: Record<string, unknown> };
    try {
      body = (await request.json()) as { id?: unknown; method?: string; params?: Record<string, unknown> };
    } catch {
      return new Response("Invalid JSON", { status: 400, headers: MCP_CORS });
    }

    const { id, method, params = {} } = body;
    if (typeof method === "string" && method.startsWith("notifications/")) {
      return new Response(null, { status: 202, headers: MCP_CORS });
    }
    if (method === "ping") return jsonRpc(id, {});
    if (method === "initialize") {
      return jsonRpc(id, {
        protocolVersion: (params.protocolVersion as string) || "2025-03-26",
        capabilities: { tools: { listChanged: false }, resources: {}, prompts: {} },
        serverInfo: { name: "astral-cortex", title: "Astral Cortex Cloud", version: "1.2.0" },
        instructions:
          "Astral Cortex Always-On Cloud Memory. Use cortex_search, cortex_get_folio, and cortex_digests to recall knowledge even when the user's PC is off. " +
          "Use cortex_save_research to save kept decisions/research — they automatically sync into the local cryptographic ledger when the PC reconnects.",
      });
    }
    if (method === "tools/list") return jsonRpc(id, { tools: TOOLS });
    if (method === "resources/list") return jsonRpc(id, { resources: [] });
    if (method === "resources/templates/list") return jsonRpc(id, { resourceTemplates: [] });
    if (method === "prompts/list") return jsonRpc(id, { prompts: [] });

    if (method === "tools/call") {
      const name = String(params.name ?? "");
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      const isWrite = name === "cortex_save_research" || name === "cortex_propose_engram";

      if (!isWrite && (await getFlag(env.DB, "reading_off"))) {
        return jsonRpc(id, textResult(JSON.stringify({ error: "READING_OFF", message: "Cortex reading is disabled." }), true));
      }
      if (isWrite && (await getFlag(env.DB, "writing_off"))) {
        return jsonRpc(id, textResult(JSON.stringify({ error: "WRITING_OFF", message: "Cortex writing is disabled." }), true));
      }

      if (name === "cortex_search") {
        const q = ftsQuery(String(args.query ?? ""));
        if (!q) return jsonRpc(id, textResult(JSON.stringify({ hits: [] })));
        const shelf = String(args.shelf ?? "all");
        const limit = Math.min(50, Math.max(1, Number(args.limit ?? 10)));
        const mode = String(args.mode ?? "compact");
        const conds = ["e.redacted = 0", `${served("e.")}`];
        const binds: unknown[] = [q];
        if (shelf === "kept" || shelf === "saved") { conds.push("e.shelf = ?"); binds.push(shelf); }
        if (args.project_slug) { conds.push("e.project_slug = ?"); binds.push(String(args.project_slug)); }
        if (args.source_app) { conds.push("e.source_app = ?"); binds.push(String(args.source_app)); }
        if (args.tag) { conds.push("e.tags_json LIKE ?"); binds.push(`%"${String(args.tag)}"%`); }
        binds.push(limit);

        const sql =
          `SELECT e.engram_id, e.created_at, e.shelf, e.author_role, e.source_app, e.title, e.content, e.project_slug, e.tags_json ` +
          `FROM engrams_fts f JOIN engrams e ON e.engram_id = f.engram_id ` +
          `WHERE engrams_fts MATCH ? AND ${conds.join(" AND ")} ORDER BY e.created_at DESC LIMIT ?`;
        const rows = await env.DB.prepare(sql).bind(...binds).all<{
          engram_id: string; created_at: string; shelf: string; author_role: string;
          source_app: string; title: string; content: string; project_slug: string | null; tags_json: string;
        }>();
        const hits = rows.results.map((r) =>
          mode === "full"
            ? { ...r, tags: JSON.parse(r.tags_json || "[]") }
            : {
                engram_id: r.engram_id,
                created_at: r.created_at,
                shelf: r.shelf,
                project_slug: r.project_slug,
                source_app: r.source_app,
                title: r.title,
                snippet: r.content.slice(0, 160),
              },
        );
        return jsonRpc(id, textResult(JSON.stringify({ count: hits.length, hits }, null, 2)));
      }

      if (name === "cortex_get_engram") {
        const row = await env.DB
          .prepare(`SELECT * FROM engrams WHERE engram_id = ? AND redacted = 0 AND ${served()}`)
          .bind(String(args.engram_id ?? ""))
          .first();
        if (!row) return jsonRpc(id, textResult("Engram not found.", true));
        const related = await getRelated(env.DB, String(args.engram_id));
        return jsonRpc(id, textResult(JSON.stringify(related.length ? { ...row, related } : row, null, 2)));
      }

      if (name === "cortex_get_folio") {
        const slug = String(args.project_slug ?? "");
        const row = await env.DB.prepare("SELECT * FROM folios WHERE project_slug = ?").bind(slug).first<{ markdown: string; status: string; updated_at: string }>();
        if (!row || !(await servable(env.DB, row.markdown))) return jsonRpc(id, textResult(`No folio found for project "${slug}".`, true));
        return jsonRpc(id, textResult(row.markdown));
      }

      if (name === "cortex_spine_snapshot") {
        const limit = Math.min(200, Math.max(1, Number(args.limit ?? 50)));
        const slug = args.project_slug ? String(args.project_slug) : null;
        const engRows = slug
          ? await env.DB.prepare(`SELECT engram_id, created_at, title, project_slug, tags_json FROM engrams WHERE shelf = 'kept' AND redacted = 0 AND ${served()} AND project_slug = ? ORDER BY created_at DESC LIMIT ?`).bind(slug, limit).all()
          : await env.DB.prepare(`SELECT engram_id, created_at, title, project_slug, tags_json FROM engrams WHERE shelf = 'kept' AND redacted = 0 AND ${served()} ORDER BY created_at DESC LIMIT ?`).bind(limit).all();
        const folRows = slug
          ? await env.DB.prepare("SELECT project_slug, title, status, updated_at, markdown FROM folios WHERE project_slug = ?").bind(slug).all()
          : await env.DB.prepare("SELECT project_slug, title, status, updated_at, markdown FROM folios ORDER BY updated_at DESC").all();
        const folios = [];
        for (const { markdown, ...folio } of folRows.results as Array<{ markdown: string }>) if (await servable(env.DB, markdown)) folios.push(folio);
        const topicRow = slug ? null : await env.DB.prepare("SELECT value FROM settings WHERE key = 'topics'").first<{ value: string }>();
        const topics = parsed<unknown[]>(topicRow?.value, []);
        return jsonRpc(id, textResult(JSON.stringify(
          { shelf: "kept", engrams: engRows.results, folios, ...(topics.length ? { topics } : {}) }, null, 2,
        )));
      }

      if (name === "cortex_digests") {
        const reqName = args.name ? String(args.name) : "";
        const rows = await servableDigests(env.DB);
        if (reqName) {
          const row = rows.find((r) => r.name === reqName);
          if (!row) return jsonRpc(id, textResult(`Digest "${reqName}" not found.`, true));
          return jsonRpc(id, textResult(`# ${row.name} (updated ${row.updated_at})\n\n${row.content}`));
        }
        const out = rows.map((r) => `## ${r.name} (${r.updated_at})\n${r.content}`).join("\n\n---\n\n");
        return jsonRpc(id, textResult(out || "No digests synced yet."));
      }

      if (name === "cortex_save_research" || name === "cortex_propose_engram") {
        const title = scrub(String(args.title ?? "").trim()).slice(0, 200);
        const content = scrub(String(args.content ?? "").trim());
        if (!title || !content) return jsonRpc(id, textResult("title and content are required.", true));
        if ((await writtenToday(env.DB)) >= MAX_DAILY_WRITES_WITH_NOTES) {
          return jsonRpc(id, textResult(JSON.stringify({ error: "DAILY_WRITE_LIMIT", message: "Not saved: today's write limit is reached. Save it again after 00:00 UTC." }), true));
        }
        const projectSlug = args.project_slug ? String(args.project_slug).toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 64) : null;
        const tags = Array.isArray(args.tags) ? withoutSecrets(args.tags.map(String).slice(0, 16)) : [];
        const shelf = name === "cortex_save_research" ? "kept" : "saved";
        const author = args.author_role === undefined ? "self" : args.author_role;
        const nowIso = new Date().toISOString();
        const idem = `cloud:${Date.now()}:${crypto.randomUUID()}`;
        const engramId = `cloud_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
        // The same rule as for the PC's push: a connector may claim nothing it could not send from there.
        const why = refusalOf({
          engram_id: engramId, shelf, title, content, tags, project_slug: projectSlug,
          author_role: author, private: args.private ?? false, redacted: args.redacted ?? false,
        });
        if (why) {
          return jsonRpc(id, textResult(JSON.stringify({ error: "NOT_ALLOWED", reason: why, message: "Not saved: it may hold a password or a key, or is redacted, too large, about a person or by someone else." }), true));
        }
        const hash = sha256(`${engramId}\n${shelf}\n${title}\n${content}`);
        const payload = { title, content, project_slug: projectSlug, tags, shelf, author_role: author, created_at: nowIso, idempotency_key: idem };

        await write(env.DB, [
          env.DB.prepare(
            "INSERT INTO engrams (engram_id, created_at, shelf, author_role, source_platform, source_app, title, content, project_slug, tags_json, redacted, sha256, updated_at) " +
              "VALUES (?, ?, ?, ?, 'manual', 'astral-cortex-cloud', ?, ?, ?, ?, 0, ?, ?)",
          ).bind(engramId, nowIso, shelf, author, title, content, projectSlug, JSON.stringify(tags), hash, nowIso),
          env.DB.prepare("INSERT INTO engrams_fts (rowid, engram_id, title, content, tags) SELECT rowid, engram_id, title, content, ? FROM engrams WHERE engram_id = ?")
            .bind(tags.join(" "), engramId),
          env.DB.prepare("INSERT INTO sync_outbox (op, idempotency_key, payload_json, created_at, pulled) VALUES (?, ?, ?, ?, 0)")
            .bind(name === "cortex_save_research" ? "save_research" : "save_engram", idem, JSON.stringify(payload), nowIso),
        ]);
        return jsonRpc(
          id,
          textResult(JSON.stringify({ ok: true, engram_id: engramId, shelf, queued_for_pc_sync: true }, null, 2)),
        );
      }

      return jsonRpc(id, textResult(`Unknown tool "${name}".`, true));
    }

    return jsonRpcError(id ?? null, -32601, `Method not found: ${String(method ?? "")}`);
  },
};
