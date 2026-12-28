// Astral Cortex Always-On Cloudflare Worker (D1 FTS5 Memory Mirror + Bidirectional Outbox Sync + Fail-Closed Kill Switches)
import { createHash } from "node:crypto";
import { createWorkerOAuth, timingSafeSame } from "./oauth";

export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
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

const SECRET_RE = [
  /\bsk-(?:ant|proj)-[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{25,}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bBearer\s+[A-Za-z0-9._-]{24,}\b/gi,
];

function scrub(text: string): string {
  let out = String(text ?? "");
  for (const re of SECRET_RE) out = out.replace(re, "[REDACTED]");
  return out;
}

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
    description: "Fetch a full Engram by engram_id from the synced cloud mirror.",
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
    description: "Return kept Engrams and Living Folios for overview or Memoria 3D Neural Spine.",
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

function textResult(text: string, isError = false) {
  return { content: [{ type: "text", text }], isError };
}

function ftsQuery(raw: string): string {
  const terms = (raw.toLowerCase().match(/[a-z0-9_-]+/g) ?? []).filter((w) => w.length > 1).slice(0, 10);
  return terms.map((t) => `"${t.replace(/"/g, "")}"*`).join(" AND ");
}

async function getFlag(db: D1Database, key: string): Promise<boolean> {
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  return row?.value === "true";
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
    });

    const { pathname } = new URL(request.url);
    if (pathname === "/health") {
      // Zero COUNT(*) table scans: reads 1 cached settings row on cold start, 0 D1 rows when warm.
      const stats = await getCachedCortexStats(env.DB);
      return Response.json({
        status: "ok",
        name: "astral-cortex",
        mode: "cloudflare-worker",
        engrams_kept: stats.engrams_kept,
        engrams_saved: stats.engrams_saved,
        folios: stats.folios,
        digests: stats.digests,
      });
    }

    const oauthResp = oauth.handle(request);
    if (oauthResp) return oauthResp;

    // ---- PC <-> Cloud Bidirectional Sync API (strictly CORTEX_TOKEN Bearer) ----
    if (pathname.startsWith("/api/sync/")) {
      const sent = /^Bearer +(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
      if (!sent || !timingSafeSame(sent, token)) return new Response("Unauthorized", { status: 401 });

      if (pathname === "/api/sync/outbox" && request.method === "GET") {
        const rows = await env.DB
          .prepare("SELECT id, op, idempotency_key, payload_json, created_at FROM sync_outbox WHERE pulled = 0 ORDER BY id ASC LIMIT 100")
          .all();
        return Response.json({ items: rows.results });
      }
      if (pathname === "/api/sync/outbox/ack" && request.method === "POST") {
        const { ids } = (await request.json()) as { ids?: number[] };
        const clean = (ids ?? []).filter((n) => Number.isInteger(n) && n > 0);
        if (clean.length) {
          await env.DB.batch(clean.map((id) => env.DB.prepare("UPDATE sync_outbox SET pulled = 1 WHERE id = ?").bind(id)));
        }
        return Response.json({ ok: true, acked: clean.length });
      }
      if (pathname === "/api/sync/state" && request.method === "GET") {
        const hashRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'sync_hash'").first<{ value: string }>().catch(() => null);
        const stats = await getCachedCortexStats(env.DB);
        return Response.json({ sync_hash: hashRow?.value ?? "", stats });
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
            project_slug: string | null; tags: string[]; redacted?: boolean; sha256: string;
          }>;
          folios?: Array<{ project_slug: string; title: string; status: string; markdown: string; sha256: string }>;
          digests?: Array<{ name: string; content: string; sha256: string }>;
          settings?: Record<string, string>;
          sync_hash?: string;
          stats?: CortexHealthStats;
        };
        const nowIso = new Date().toISOString();
        const stmts: D1PreparedStatement[] = [];
        for (const e of body.engrams ?? []) {
          const tagsJson = JSON.stringify(e.tags ?? []);
          const tagsFlat = (e.tags ?? []).join(" ");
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
        for (const f of body.folios ?? []) {
          stmts.push(
            env.DB.prepare(
              "INSERT INTO folios (project_slug, title, status, markdown, sha256, updated_at) VALUES (?, ?, ?, ?, ?, ?) " +
                "ON CONFLICT(project_slug) DO UPDATE SET title=excluded.title, status=excluded.status, markdown=excluded.markdown, sha256=excluded.sha256, updated_at=excluded.updated_at",
            ).bind(f.project_slug, f.title, f.status, scrub(f.markdown), f.sha256, nowIso),
          );
        }
        for (const d of body.digests ?? []) {
          stmts.push(
            env.DB.prepare(
              "INSERT INTO digests (name, content, sha256, updated_at) VALUES (?, ?, ?, ?) " +
                "ON CONFLICT(name) DO UPDATE SET content=excluded.content, sha256=excluded.sha256, updated_at=excluded.updated_at",
            ).bind(d.name, scrub(d.content), d.sha256, nowIso),
          );
        }
        for (const [k, v] of Object.entries(body.settings ?? {})) {
          stmts.push(
            env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(k, String(v)),
          );
        }
        if (typeof body.sync_hash === "string") {
          stmts.push(
            env.DB.prepare("INSERT INTO settings (key, value) VALUES ('sync_hash', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
              .bind(body.sync_hash),
          );
        }
        if (body.stats) {
          stmts.push(
            env.DB.prepare("INSERT INTO settings (key, value) VALUES ('health_stats', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
              .bind(JSON.stringify(body.stats)),
          );
          cortexStatsCache = { at: Date.now(), stats: body.stats };
        }
        if (stmts.length) await env.DB.batch(stmts);
        return Response.json({
          ok: true,
          upserted: {
            engrams: body.engrams?.length ?? 0,
            folios: body.folios?.length ?? 0,
            digests: body.digests?.length ?? 0,
          },
        });
      }
      return new Response("Not found", { status: 404 });
    }

    // ---- MCP Endpoint (Always-On) ----
    if (pathname !== "/mcp") return new Response("Not found", { status: 404 });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: MCP_CORS });

    const denied = oauth.guard(request);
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
        const conds = ["e.redacted = 0"];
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
          .prepare("SELECT * FROM engrams WHERE engram_id = ? AND redacted = 0")
          .bind(String(args.engram_id ?? ""))
          .first();
        if (!row) return jsonRpc(id, textResult("Engram not found.", true));
        return jsonRpc(id, textResult(JSON.stringify(row, null, 2)));
      }

      if (name === "cortex_get_folio") {
        const slug = String(args.project_slug ?? "");
        const row = await env.DB.prepare("SELECT * FROM folios WHERE project_slug = ?").bind(slug).first<{ markdown: string; status: string; updated_at: string }>();
        if (!row) return jsonRpc(id, textResult(`No folio found for project "${slug}".`, true));
        return jsonRpc(id, textResult(row.markdown));
      }

      if (name === "cortex_spine_snapshot") {
        const limit = Math.min(200, Math.max(1, Number(args.limit ?? 50)));
        const slug = args.project_slug ? String(args.project_slug) : null;
        const engRows = slug
          ? await env.DB.prepare("SELECT engram_id, created_at, title, project_slug, tags_json FROM engrams WHERE shelf = 'kept' AND redacted = 0 AND project_slug = ? ORDER BY created_at DESC LIMIT ?").bind(slug, limit).all()
          : await env.DB.prepare("SELECT engram_id, created_at, title, project_slug, tags_json FROM engrams WHERE shelf = 'kept' AND redacted = 0 ORDER BY created_at DESC LIMIT ?").bind(limit).all();
        const folRows = slug
          ? await env.DB.prepare("SELECT project_slug, title, status, updated_at FROM folios WHERE project_slug = ?").bind(slug).all()
          : await env.DB.prepare("SELECT project_slug, title, status, updated_at FROM folios ORDER BY updated_at DESC").all();
        return jsonRpc(id, textResult(JSON.stringify({ shelf: "kept", engrams: engRows.results, folios: folRows.results }, null, 2)));
      }

      if (name === "cortex_digests") {
        const reqName = args.name ? String(args.name) : "";
        if (reqName) {
          const row = await env.DB.prepare("SELECT name, content, updated_at FROM digests WHERE name = ?").bind(reqName).first<{ name: string; content: string; updated_at: string }>();
          if (!row) return jsonRpc(id, textResult(`Digest "${reqName}" not found.`, true));
          return jsonRpc(id, textResult(`# ${row.name} (updated ${row.updated_at})\n\n${row.content}`));
        }
        const rows = await env.DB.prepare("SELECT name, content, updated_at FROM digests ORDER BY name").all<{ name: string; content: string; updated_at: string }>();
        const out = rows.results.map((r) => `## ${r.name} (${r.updated_at})\n${r.content}`).join("\n\n---\n\n");
        return jsonRpc(id, textResult(out || "No digests synced yet."));
      }

      if (name === "cortex_save_research" || name === "cortex_propose_engram") {
        const title = scrub(String(args.title ?? "").trim()).slice(0, 200);
        const content = scrub(String(args.content ?? "").trim());
        if (!title || !content) return jsonRpc(id, textResult("title and content are required.", true));
        const projectSlug = args.project_slug ? String(args.project_slug).toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 64) : null;
        const tags = Array.isArray(args.tags) ? args.tags.map(String).slice(0, 16) : [];
        const shelf = name === "cortex_save_research" ? "kept" : "saved";
        const nowIso = new Date().toISOString();
        const idem = `cloud:${Date.now()}:${crypto.randomUUID()}`;
        const engramId = `cloud_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
        const hash = sha256(`${engramId}\n${shelf}\n${title}\n${content}`);
        const payload = { title, content, project_slug: projectSlug, tags, shelf, created_at: nowIso, idempotency_key: idem };

        await env.DB.batch([
          env.DB.prepare(
            "INSERT INTO engrams (engram_id, created_at, shelf, author_role, source_platform, source_app, title, content, project_slug, tags_json, redacted, sha256, updated_at) " +
              "VALUES (?, ?, ?, 'self', 'manual', 'astral-cortex-cloud', ?, ?, ?, ?, 0, ?, ?)",
          ).bind(engramId, nowIso, shelf, title, content, projectSlug, JSON.stringify(tags), hash, nowIso),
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
