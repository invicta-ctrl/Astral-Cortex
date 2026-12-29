import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AuditEntry,
  AuthorRole,
  Engram,
  Folio,
  GraphEdge,
  GraphNode,
  PermissionTier,
  Proposal,
  Shelf,
  ShelfFilter,
  SpineSnapshotResponse,
  SynapseRelation,
} from "../types.js";
import { alike, initLearning, strengthen, topicsOf, usedWith, type TopicGroup } from "./learning.js";
import { cosineSimilarity, NullEmbeddingProvider, type EmbeddingProvider } from "./embeddings.js";

export interface SearchQuery {
  query: string;
  author_role?: AuthorRole;
  shelf?: ShelfFilter;
  project_slug?: string;
  source_app?: string;
  tag?: string;
  include_tools?: boolean;
  include_subagents?: boolean;
  mode?: "compact" | "full";
  from?: string;
  to?: string;
  limit?: number;
}

export interface SearchHit {
  engram_id: string;
  title: string;
  snippet: string;
  author_role: AuthorRole;
  shelf: Shelf;
  source_platform: string;
  source_app?: string | null;
  created_at: string;
  project_slug: string | null;
  pasted_mixed: boolean;
  score: number;
}

export interface DigestStats {
  generated_at: string;
  total_kept: number;
  total_saved: number;
  by_source: Record<string, number>;
  by_project: Array<{ project_slug: string; kept: number; saved: number; latest: string }>;
  recent_sessions: Array<{ session_id: string; source_app: string; project_slug: string | null; turns: number; last_at: string }>;
  tool_total: number;
  top_tools: Array<{ tool: string; count: number; errors: number }>;
}

/** Everything the index holds that the ledger does not, so an archive or a move can carry it. */
export interface IndexState {
  folios: Folio[];
  proposals: Proposal[];
  audit: Array<Omit<AuditEntry, "id">>;
  settings: Record<string, string>;
  /** Learned from use, so it cannot be worked out again. Missing in archives made before it existed. */
  bonds?: Array<{ a: string; b: string; weight: number; used_at: number }>;
}

/** Links the index suggests beside the ones in the records. */
const MAX_LEARNED = 5;

export class CortexIndex {
  private readonly db: DatabaseSync;
  private embeddingProvider: EmbeddingProvider;

  constructor(dbPath: string, embeddingProvider: EmbeddingProvider = new NullEmbeddingProvider()) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.embeddingProvider = embeddingProvider;
    try {
      this.db.exec("PRAGMA busy_timeout = 5000;");
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA foreign_keys = ON;");
      this.initSchema();
    } catch (err) {
      // Let go of a damaged file, or Windows will not allow it to be set aside.
      this.db.close();
      throw err;
    }
  }

  setEmbeddingProvider(provider: EmbeddingProvider): void {
    this.embeddingProvider = provider;
  }

  close(): void {
    this.db.close();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS engrams (
        engram_id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        author_role TEXT NOT NULL CHECK (author_role IN ('self', 'ai', 'other')),
        shelf TEXT NOT NULL DEFAULT 'kept' CHECK (shelf IN ('kept', 'saved')),
        source_platform TEXT NOT NULL,
        source_app TEXT,
        source_conversation_id TEXT,
        idempotency_key TEXT,
        title TEXT NOT NULL,
        content TEXT,
        redacted INTEGER NOT NULL DEFAULT 0,
        private INTEGER NOT NULL DEFAULT 0,
        pasted_mixed INTEGER NOT NULL DEFAULT 0,
        word_count INTEGER NOT NULL DEFAULT 0,
        tags_json TEXT NOT NULL DEFAULT '[]',
        project_slug TEXT,
        version_of TEXT,
        payload_hash TEXT NOT NULL,
        envelope_hash TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_engrams_created_at ON engrams(created_at);
      CREATE INDEX IF NOT EXISTS idx_engrams_project_role ON engrams(project_slug, author_role, source_platform);
      CREATE INDEX IF NOT EXISTS idx_engrams_visibility ON engrams(private, redacted);

      CREATE VIRTUAL TABLE IF NOT EXISTS engrams_fts USING fts5(
        engram_id UNINDEXED,
        title,
        content,
        tags,
        tokenize = 'porter unicode61'
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS fts_human USING fts5(
        engram_id UNINDEXED,
        title,
        content,
        tags,
        tokenize = 'porter unicode61'
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS fts_ai USING fts5(
        engram_id UNINDEXED,
        title,
        content,
        tags,
        tokenize = 'porter unicode61'
      );

      CREATE TABLE IF NOT EXISTS synapses (
        source_id TEXT NOT NULL,
        target_id TEXT NOT NULL,
        relation TEXT NOT NULL CHECK (relation IN ('authored', 'provenance', 'inferred')),
        weight REAL NOT NULL DEFAULT 1.0,
        PRIMARY KEY (source_id, target_id, relation)
      );
      CREATE INDEX IF NOT EXISTS idx_synapses_target ON synapses(target_id);

      CREATE TABLE IF NOT EXISTS embeddings (
        engram_id TEXT PRIMARY KEY,
        backend TEXT NOT NULL,
        vector_blob BLOB NOT NULL
      );

      CREATE TABLE IF NOT EXISTS folios (
        folio_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        intent TEXT NOT NULL,
        project_slug TEXT,
        status TEXT NOT NULL CHECK (status IN ('fresh', 'stale')),
        updated_at TEXT NOT NULL,
        export_path TEXT,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_folios_project ON folios(project_slug);

      CREATE TABLE IF NOT EXISTS proposals (
        proposal_id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        action TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
        created_at TEXT NOT NULL,
        decision_note TEXT,
        decided_at TEXT,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        client_id TEXT NOT NULL,
        tier TEXT NOT NULL,
        tool_or_resource TEXT NOT NULL,
        allowed INTEGER NOT NULL,
        reason TEXT NOT NULL,
        returned_ids_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    this.ensureV11Columns();
    initLearning(this.db);
    this.backfillDualFtsIfNeeded();
  }

  private backfillDualFtsIfNeeded(): void {
    const countOf = (sql: string) =>
      Number((this.db.prepare(sql).get() as { c?: number } | undefined)?.c ?? 0);
    const expectedHuman = countOf(
      "SELECT COUNT(*) AS c FROM engrams WHERE author_role = 'self' AND private = 0 AND redacted = 0 AND content IS NOT NULL",
    );
    const actualHuman = countOf("SELECT COUNT(*) AS c FROM fts_human");
    const expectedAi = countOf(
      "SELECT COUNT(*) AS c FROM engrams WHERE author_role = 'ai' AND private = 0 AND redacted = 0 AND content IS NOT NULL",
    );
    const actualAi = countOf("SELECT COUNT(*) AS c FROM fts_ai");
    if (actualHuman === expectedHuman && actualAi === expectedAi) return;

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      if (actualHuman !== expectedHuman) {
        this.db.exec("DELETE FROM fts_human;");
        this.db.exec(`
          INSERT INTO fts_human (engram_id, title, content, tags)
          SELECT e.engram_id, e.title, e.content,
            COALESCE((SELECT group_concat(value, ' ') FROM json_each(e.tags_json)), '')
          FROM engrams e
          WHERE e.author_role = 'self' AND e.private = 0 AND e.redacted = 0 AND e.content IS NOT NULL
        `);
      }
      if (actualAi !== expectedAi) {
        this.db.exec("DELETE FROM fts_ai;");
        this.db.exec(`
          INSERT INTO fts_ai (engram_id, title, content, tags)
          SELECT e.engram_id, e.title, e.content,
            COALESCE((SELECT group_concat(value, ' ') FROM json_each(e.tags_json)), '')
          FROM engrams e
          WHERE e.author_role = 'ai' AND e.private = 0 AND e.redacted = 0 AND e.content IS NOT NULL
        `);
      }
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
  }

  private ensureV11Columns(): void {
    const cols = this.db.prepare("PRAGMA table_info(engrams)").all() as Array<Record<string, unknown>>;
    const names = new Set(cols.map((c) => String(c.name)));
    if (!names.has("shelf")) {
      this.db.exec("ALTER TABLE engrams ADD COLUMN shelf TEXT NOT NULL DEFAULT 'kept' CHECK (shelf IN ('kept', 'saved'));");
    }
    if (!names.has("source_app")) {
      this.db.exec("ALTER TABLE engrams ADD COLUMN source_app TEXT;");
    }
    if (!names.has("idempotency_key")) {
      this.db.exec("ALTER TABLE engrams ADD COLUMN idempotency_key TEXT;");
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_engrams_shelf ON engrams(shelf, private, redacted);");
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_engrams_idempotency ON engrams(idempotency_key) WHERE idempotency_key IS NOT NULL;");

    const pCols = this.db.prepare("PRAGMA table_info(proposals)").all() as Array<Record<string, unknown>>;
    const pNames = new Set(pCols.map((c) => String(c.name)));
    if (!pNames.has("decision_note")) {
      this.db.exec("ALTER TABLE proposals ADD COLUMN decision_note TEXT;");
    }
    if (!pNames.has("decided_at")) {
      this.db.exec("ALTER TABLE proposals ADD COLUMN decided_at TEXT;");
    }
  }

  exportState(): IndexState {
    const settings = this.db.prepare("SELECT key, value FROM settings").all() as Array<Record<string, unknown>>;
    return {
      folios: this.listFolios(),
      proposals: this.listProposals(),
      audit: this.listAudit(Number.MAX_SAFE_INTEGER).reverse().map(({ id: _id, ...entry }) => entry),
      settings: Object.fromEntries(settings.map((r) => [String(r.key), String(r.value)])),
      bonds: this.db.prepare("SELECT a, b, weight, used_at FROM bonds").all() as unknown as NonNullable<IndexState["bonds"]>,
    };
  }

  /** Replaces the searchable records with the ledger's, and optionally the state beside them, in one step. */
  rebuild(engrams: Engram[], state?: IndexState): void {
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const next = state ?? this.exportState();
      this.db.exec("DELETE FROM engrams; DELETE FROM engrams_fts; DELETE FROM fts_human; DELETE FROM fts_ai; DELETE FROM synapses;");
      for (const e of engrams) this.indexEngram(e);
      this.db.exec("DELETE FROM embeddings WHERE engram_id NOT IN (SELECT engram_id FROM engrams WHERE private = 0 AND redacted = 0);");
      if (state) this.db.exec("DELETE FROM folios;");
      // Folios last: indexing their project's records marks them stale.
      for (const f of next.folios) this.saveFolio(f);
      if (state) {
        this.db.exec("DELETE FROM proposals; DELETE FROM agent_audit; DELETE FROM settings;");
        for (const p of state.proposals) this.saveProposal(p);
        for (const a of state.audit) this.logAudit(a);
        for (const [k, v] of Object.entries(state.settings)) this.setSetting(k, v);
        this.db.exec("DELETE FROM bonds;");
        const bond = this.db.prepare("INSERT OR REPLACE INTO bonds (a, b, weight, used_at) VALUES (?, ?, ?, ?)");
        for (const b of state.bonds ?? []) bond.run(b.a, b.b, b.weight, b.used_at);
      }
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
  }

  hasIdempotencyKey(key: string): string | null {
    const row = this.db
      .prepare("SELECT engram_id FROM engrams WHERE idempotency_key = ?")
      .get(key) as Record<string, unknown> | undefined;
    return row ? String(row.engram_id) : null;
  }

  indexEngram(engram: Engram): void {
    const known = this.db.prepare("SELECT 1 FROM engrams WHERE engram_id = ?").get(engram.engram_id);
    const upsert = this.db.prepare(`
      INSERT INTO engrams (
        engram_id, created_at, author_role, shelf, source_platform, source_app,
        source_conversation_id, idempotency_key, title, content, redacted, private,
        pasted_mixed, word_count, tags_json, project_slug, version_of, payload_hash, envelope_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(engram_id) DO UPDATE SET
        content = excluded.content,
        redacted = excluded.redacted,
        private = excluded.private,
        shelf = excluded.shelf,
        tags_json = excluded.tags_json,
        project_slug = excluded.project_slug
    `);

    upsert.run(
      engram.engram_id,
      engram.created_at,
      engram.author_role,
      engram.shelf ?? "kept",
      engram.source_platform,
      engram.source_app ?? null,
      engram.source_conversation_id,
      engram.idempotency_key ?? null,
      engram.title,
      engram.redacted ? null : engram.content,
      engram.redacted ? 1 : 0,
      engram.private ? 1 : 0,
      engram.pasted_mixed ? 1 : 0,
      engram.word_count,
      JSON.stringify(engram.tags),
      engram.project_slug,
      engram.version_of,
      engram.crypto.payload_hash,
      engram.crypto.envelope_hash,
    );

    // Keep FTS5 strictly free of redacted or private payloads. Finding a row there by its ID reads the whole table, so a new
    // record, which has none, skips it.
    if (known) {
      this.db.prepare("DELETE FROM engrams_fts WHERE engram_id = ?").run(engram.engram_id);
      this.db.prepare("DELETE FROM fts_human WHERE engram_id = ?").run(engram.engram_id);
      this.db.prepare("DELETE FROM fts_ai WHERE engram_id = ?").run(engram.engram_id);
    }
    if (!engram.redacted && !engram.private && engram.content !== null) {
      const tagStr = engram.tags.join(" ");
      this.db
        .prepare("INSERT INTO engrams_fts (engram_id, title, content, tags) VALUES (?, ?, ?, ?)")
        .run(engram.engram_id, engram.title, engram.content, tagStr);
      if (engram.author_role === "self") {
        this.db
          .prepare("INSERT INTO fts_human (engram_id, title, content, tags) VALUES (?, ?, ?, ?)")
          .run(engram.engram_id, engram.title, engram.content, tagStr);
      } else if (engram.author_role === "ai") {
        this.db
          .prepare("INSERT INTO fts_ai (engram_id, title, content, tags) VALUES (?, ?, ?, ?)")
          .run(engram.engram_id, engram.title, engram.content, tagStr);
      }
    }

    const insSynapse = this.db.prepare(`
      INSERT OR REPLACE INTO synapses (source_id, target_id, relation, weight)
      VALUES (?, ?, ?, ?)
    `);
    for (const s of engram.synapses) {
      insSynapse.run(engram.engram_id, s.target_id, s.relation, s.weight);
    }

    // Deterministically mark any Folio linked to this project_slug as stale ONLY for shelf === "kept".
    // Auto-ingested shelf === "saved" session turns stay linked without spamming stale alerts on human Folios.
    if (engram.project_slug && (engram.shelf ?? "kept") === "kept") {
      this.markFoliosStaleForProject(engram.project_slug);
    }
  }

  async indexEmbeddingIfAvailable(engram: Engram): Promise<boolean> {
    if (engram.redacted || engram.private || !engram.content) return false;
    const vec = await this.embeddingProvider.embed(`${engram.title}\n${engram.content}`);
    if (!vec) return false;
    const blob = Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
    this.db
      .prepare("INSERT OR REPLACE INTO embeddings (engram_id, backend, vector_blob) VALUES (?, ?, ?)")
      .run(engram.engram_id, this.embeddingProvider.backend, blob);
    return true;
  }

  markRedacted(engramId: string): void {
    this.db.prepare("UPDATE engrams SET content = NULL, redacted = 1 WHERE engram_id = ?").run(engramId);
    this.db.prepare("DELETE FROM engrams_fts WHERE engram_id = ?").run(engramId);
    this.db.prepare("DELETE FROM fts_human WHERE engram_id = ?").run(engramId);
    this.db.prepare("DELETE FROM fts_ai WHERE engram_id = ?").run(engramId);
    this.db.prepare("DELETE FROM embeddings WHERE engram_id = ?").run(engramId);
    this.db.prepare("DELETE FROM bonds WHERE a = ?1 OR b = ?1").run(engramId);
  }

  /** Dual-layer FTS5 search directly targeting `fts_human` or `fts_ai`. */
  searchLayer(layer: "human" | "ai", query: string, limit = 20): Array<{ engram_id: string; title: string; snippet: string; score: number }> {
    const safeQuery = query
      .replace(/["*^():]/g, " ")
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((t) => `"${t}"`)
      .join(" OR ");
    if (!safeQuery) return [];
    const table = layer === "human" ? "fts_human" : "fts_ai";
    const rows = this.db
      .prepare(`
        SELECT engram_id, title, substr(content, 1, 160) AS snippet, (-bm25(${table}, 0.0, 5.0, 1.0, 2.0)) AS score
        FROM ${table}
        WHERE ${table} MATCH ?
        ORDER BY score DESC
        LIMIT ?
      `)
      .all(safeQuery, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      engram_id: String(r.engram_id),
      title: String(r.title),
      snippet: String(r.snippet ?? ""),
      score: Number(r.score ?? 0),
    }));
  }

  /** Additively updates index tags for an Engram without mutating ledger content. */
  mergeEngramTags(engramId: string, newTags: string[]): string[] {
    const row = this.db
      .prepare("SELECT tags_json, title, content, author_role, private, redacted FROM engrams WHERE engram_id = ?")
      .get(engramId) as Record<string, unknown> | undefined;
    if (!row) return [];
    const existing: string[] = JSON.parse(String(row.tags_json ?? "[]"));
    const merged = [...new Set([...existing, ...newTags.map((t) => t.trim().toLowerCase()).filter(Boolean)])];
    this.db.prepare("UPDATE engrams SET tags_json = ? WHERE engram_id = ?").run(JSON.stringify(merged), engramId);
    if (!row.private && !row.redacted && row.content !== null) {
      const tagStr = merged.join(" ");
      this.db.prepare("DELETE FROM engrams_fts WHERE engram_id = ?").run(engramId);
      this.db.prepare("INSERT INTO engrams_fts (engram_id, title, content, tags) VALUES (?, ?, ?, ?)").run(
        engramId,
        String(row.title),
        String(row.content),
        tagStr,
      );
      if (row.author_role === "self") {
        this.db.prepare("DELETE FROM fts_human WHERE engram_id = ?").run(engramId);
        this.db.prepare("INSERT INTO fts_human (engram_id, title, content, tags) VALUES (?, ?, ?, ?)").run(
          engramId,
          String(row.title),
          String(row.content),
          tagStr,
        );
      } else if (row.author_role === "ai") {
        this.db.prepare("DELETE FROM fts_ai WHERE engram_id = ?").run(engramId);
        this.db.prepare("INSERT INTO fts_ai (engram_id, title, content, tags) VALUES (?, ?, ?, ?)").run(
          engramId,
          String(row.title),
          String(row.content),
          tagStr,
        );
      }
    }
    return merged;
  }

  upsertSynapse(sourceId: string, targetId: string, relation: SynapseRelation, weight: number): void {
    this.db
      .prepare("INSERT OR REPLACE INTO synapses (source_id, target_id, relation, weight) VALUES (?, ?, ?, ?)")
      .run(sourceId, targetId, relation, weight);
  }

  deleteSynapse(sourceId: string, targetId: string, relation: SynapseRelation): void {
    this.db
      .prepare("DELETE FROM synapses WHERE source_id = ? AND target_id = ? AND relation = ?")
      .run(sourceId, targetId, relation);
  }

  /** Fast O(1) lookup for citation verification and guardrail role checks (includes private/redacted flags). */
  getCitationMeta(engramId: string): Pick<Engram, "engram_id" | "author_role" | "private" | "redacted"> | null {
    const row = this.db
      .prepare("SELECT engram_id, author_role, private, redacted FROM engrams WHERE engram_id = ?")
      .get(engramId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      engram_id: String(row.engram_id),
      author_role: row.author_role as AuthorRole,
      private: Boolean(row.private),
      redacted: Boolean(row.redacted),
    };
  }

  /** Returns non-private, non-redacted Engrams with zero synapses (orphans). */
  listOrphanEngrams(limit = 50): Array<{ engram_id: string; title: string; author_role: AuthorRole; created_at: string; project_slug: string | null }> {
    const rows = this.db
      .prepare(`
        SELECT e.engram_id, e.title, e.author_role, e.created_at, e.project_slug
        FROM engrams e
        WHERE e.private = 0 AND e.redacted = 0 AND e.shelf = 'kept'
          AND NOT EXISTS (
            SELECT 1 FROM synapses s WHERE s.source_id = e.engram_id OR s.target_id = e.engram_id
          )
        ORDER BY e.created_at DESC
        LIMIT ?
      `)
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      engram_id: String(r.engram_id),
      title: String(r.title),
      author_role: String(r.author_role) as AuthorRole,
      created_at: String(r.created_at),
      project_slug: r.project_slug ? String(r.project_slug) : null,
    }));
  }

  /** Returns latest non-private, non-redacted saved snippets excluding layer:tool noise. */
  listRecentSavedSnippets(
    projectSlug?: string | null,
    limit = 5,
  ): Array<{ engram_id: string; project_slug: string | null; author_role: AuthorRole; created_at: string; snippet: string }> {
    const cap = Math.min(Math.max(1, limit), 20);
    const clauses = [
      "private = 0",
      "redacted = 0",
      "shelf = 'saved'",
      "author_role != 'other'",
      "tags_json NOT LIKE '%\"layer:tool\"%'",
    ];
    const params: Array<string | number> = [];
    if (projectSlug) {
      clauses.push("project_slug = ?");
      params.push(projectSlug);
    }
    params.push(cap);
    const rows = this.db
      .prepare(`
        SELECT engram_id, project_slug, author_role, created_at, COALESCE(substr(content, 1, 100), '') AS snippet
        FROM engrams
        WHERE ${clauses.join(" AND ")}
        ORDER BY created_at DESC
        LIMIT ?
      `)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      engram_id: String(r.engram_id),
      project_slug: r.project_slug ? String(r.project_slug) : null,
      author_role: r.author_role as AuthorRole,
      created_at: String(r.created_at),
      snippet: String(r.snippet).replace(/\s+/g, " ").trim(),
    }));
  }

  /** Returns recent non-private, non-redacted `self` Engrams. */
  listRecentSelfEngrams(limit = 20): Array<{ engram_id: string; title: string; created_at: string; project_slug: string | null; tags: string[] }> {
    const rows = this.db
      .prepare(`
        SELECT engram_id, title, created_at, project_slug, tags_json
        FROM engrams
        WHERE author_role = 'self' AND private = 0 AND redacted = 0
        ORDER BY created_at DESC
        LIMIT ?
      `)
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      engram_id: String(r.engram_id),
      title: String(r.title),
      created_at: String(r.created_at),
      project_slug: r.project_slug ? String(r.project_slug) : null,
      tags: JSON.parse(String(r.tags_json ?? "[]")) as string[],
    }));
  }

  /** Two records were opened in one sitting. */
  noteUsedTogether(one: string, other: string, now?: number): void {
    strengthen(this.db, one, other, now);
  }

  /** What the newest kept records are about, by the words they share. */
  topics(): TopicGroup[] {
    return topicsOf(this.db);
  }

  /**
   * Zero-AI FTS5 BM25 search with title 5x boost and self (non-pasted_mixed) 1.3x boost.
   * Strictly excludes private = 1 and redacted = 1.
   */
  search(q: SearchQuery): SearchHit[] {
    const limit = q.limit ?? 20;
    const safeQuery = q.query
      .replace(/["*^():]/g, " ")
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((t) => `"${t}"`)
      .join(" OR ");
    if (!safeQuery) return [];

    const conditions = ["e.private = 0", "e.redacted = 0"];
    const params: Array<string | number> = [safeQuery];

    if (q.author_role) {
      conditions.push("e.author_role = ?");
      params.push(q.author_role);
    }
    if (q.shelf && q.shelf !== "all") {
      conditions.push("e.shelf = ?");
      params.push(q.shelf);
    }
    if (q.project_slug) {
      conditions.push("e.project_slug = ?");
      params.push(q.project_slug);
    }
    if (q.source_app) {
      conditions.push("e.source_app = ?");
      params.push(q.source_app);
    }
    if (q.tag) {
      conditions.push("e.tags_json LIKE ?");
      params.push(`%"${q.tag.replace(/[%_"]/g, "")}"%`);
    }
    if (!q.include_tools && q.author_role !== "other") {
      conditions.push("e.tags_json NOT LIKE '%\"layer:tool\"%'");
    }
    if (q.include_subagents === false) {
      conditions.push("e.tags_json NOT LIKE '%\"layer:subagent\"%'");
    }
    if (q.from) {
      conditions.push("e.created_at >= ?");
      params.push(q.from);
    }
    if (q.to) {
      conditions.push("e.created_at <= ?");
      params.push(q.to);
    }

    const snippetLen = q.mode === "full" ? 240 : 160;
    params.push(limit);

    // SQLite bm25() returns negative scores (more negative = better match).
    // Multiply by -1 to get positive relevance, weighting title=5.0, content=1.0, tags=2.0,
    // and boost author_role='self' (when pasted_mixed=0) by 1.3x.
    const sql = `
      SELECT
        e.engram_id,
        e.title,
        COALESCE(substr(e.content, 1, ${snippetLen}), '') AS snippet,
        e.author_role,
        e.shelf,
        e.source_platform,
        e.source_app,
        e.created_at,
        e.project_slug,
        e.pasted_mixed,
        (-bm25(engrams_fts, 0.0, 5.0, 1.0, 2.0) + 1.0) *
          CASE WHEN e.author_role = 'self' AND e.pasted_mixed = 0 THEN 1.3 ELSE 1.0 END *
          CASE WHEN e.shelf = 'kept' THEN 1.15 ELSE 1.0 END AS score
      FROM engrams_fts
      JOIN engrams e ON e.engram_id = engrams_fts.engram_id
      WHERE engrams_fts MATCH ?
        AND ${conditions.join(" AND ")}
      ORDER BY score DESC, e.created_at DESC
      LIMIT ?
    `;

    const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      engram_id: String(r.engram_id),
      title: String(r.title),
      snippet: String(r.snippet),
      author_role: r.author_role as AuthorRole,
      shelf: (r.shelf as Shelf) ?? "kept",
      source_platform: String(r.source_platform),
      source_app: r.source_app ? String(r.source_app) : null,
      created_at: String(r.created_at),
      project_slug: r.project_slug ? String(r.project_slug) : null,
      pasted_mixed: Boolean(r.pasted_mixed),
      score: Number(r.score),
    }));
  }

  async hybridSearch(q: SearchQuery): Promise<SearchHit[]> {
    const ftsHits = this.search(q);
    if (this.embeddingProvider.backend === "none") return ftsHits;
    const qVec = await this.embeddingProvider.embed(q.query);
    if (!qVec) return ftsHits;

    const embRows = this.db
      .prepare(`
        SELECT emb.engram_id, emb.vector_blob, e.author_role, e.pasted_mixed
        FROM embeddings emb
        JOIN engrams e ON e.engram_id = emb.engram_id
        WHERE e.private = 0 AND e.redacted = 0
      `)
      .all() as Array<Record<string, unknown>>;

    const vecScores = new Map<string, number>();
    for (const r of embRows) {
      const buf = r.vector_blob as Uint8Array;
      const vec = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
      const sim = cosineSimilarity(qVec, vec);
      const boost = r.author_role === "self" && !r.pasted_mixed ? 1.3 : 1.0;
      vecScores.set(String(r.engram_id), sim * boost);
    }

    return ftsHits
      .map((h) => ({ ...h, score: h.score + (vecScores.get(h.engram_id) ?? 0) }))
      .sort((a, b) => b.score - a.score);
  }

  queryChronological(options?: { from?: string; to?: string; author_role?: AuthorRole; project_slug?: string; limit?: number }): Array<Record<string, unknown>> {
    const conditions = ["private = 0", "redacted = 0"];
    const params: Array<string | number> = [];
    if (options?.from) { conditions.push("created_at >= ?"); params.push(options.from); }
    if (options?.to) { conditions.push("created_at <= ?"); params.push(options.to); }
    if (options?.author_role) { conditions.push("author_role = ?"); params.push(options.author_role); }
    if (options?.project_slug) { conditions.push("project_slug = ?"); params.push(options.project_slug); }
    params.push(options?.limit ?? 100);

    return this.db
      .prepare(`
        SELECT engram_id, created_at, author_role, source_platform, title, project_slug, pasted_mixed, word_count
        FROM engrams
        WHERE ${conditions.join(" AND ")}
        ORDER BY created_at ASC
        LIMIT ?
      `)
      .all(...params) as Array<Record<string, unknown>>;
  }

  countByProject(projectSlug: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM engrams WHERE project_slug = ? AND redacted = 0")
      .get(projectSlug) as Record<string, unknown>;
    return Number(row?.cnt ?? 0);
  }

  getKeptAnchorIdsForProject(projectSlug: string, limit = 3): string[] {
    const rows = this.db
      .prepare(`
        SELECT engram_id
        FROM engrams
        WHERE project_slug = ? AND shelf = 'kept' AND private = 0 AND redacted = 0
        ORDER BY created_at DESC
        LIMIT ?
      `)
      .all(projectSlug, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => String(r.engram_id));
  }

  getLatestEngramIdForSession(sessionId: string): string | null {
    const row = this.db
      .prepare(`
        SELECT engram_id
        FROM engrams
        WHERE source_conversation_id = ? AND private = 0 AND redacted = 0
        ORDER BY created_at DESC
        LIMIT 1
      `)
      .get(sessionId) as Record<string, unknown> | undefined;
    return row ? String(row.engram_id) : null;
  }

  getAuditIndexSummary(): {
    engrams_total: number;
    engrams_kept: number;
    engrams_saved: number;
    kept_leaks: number;
    by_source: Record<string, number>;
    by_account: Record<string, number>;
  } {
    const counts = this.db
      .prepare(`
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN shelf = 'kept' THEN 1 ELSE 0 END) AS kept,
          SUM(CASE WHEN shelf = 'saved' THEN 1 ELSE 0 END) AS saved,
          SUM(CASE WHEN shelf = 'kept' AND (
            tags_json LIKE '%"layer:ai-session"%' OR
            tags_json LIKE '%"layer:tool"%' OR
            tags_json LIKE '%"layer:subagent"%'
          ) THEN 1 ELSE 0 END) AS leaks
        FROM engrams
      `)
      .get() as Record<string, unknown>;

    const srcRows = this.db
      .prepare(`
        SELECT COALESCE(source_app, source_platform) AS src, COUNT(*) AS cnt
        FROM engrams
        GROUP BY src
        ORDER BY cnt DESC
      `)
      .all() as Array<Record<string, unknown>>;
    const bySource: Record<string, number> = {};
    for (const r of srcRows) bySource[String(r.src)] = Number(r.cnt ?? 0);

    const accRows = this.db
      .prepare("SELECT tags_json FROM engrams WHERE tags_json LIKE '%\"account:%'")
      .all() as Array<Record<string, unknown>>;
    const byAccount: Record<string, number> = {};
    for (const r of accRows) {
      try {
        const tags = JSON.parse(String(r.tags_json ?? "[]")) as string[];
        for (const t of tags) {
          if (typeof t === "string" && t.startsWith("account:")) {
            const slot = t.slice("account:".length);
            if (slot) byAccount[slot] = (byAccount[slot] ?? 0) + 1;
          }
        }
      } catch {
        // skip malformed tags_json
      }
    }

    return {
      engrams_total: Number(counts?.total ?? 0),
      engrams_kept: Number(counts?.kept ?? 0),
      engrams_saved: Number(counts?.saved ?? 0),
      kept_leaks: Number(counts?.leaks ?? 0),
      by_source: bySource,
      by_account: byAccount,
    };
  }

  getDigestStats(): DigestStats {
    const shelfRows = this.db
      .prepare("SELECT shelf, COUNT(*) AS cnt FROM engrams WHERE private = 0 AND redacted = 0 GROUP BY shelf")
      .all() as Array<Record<string, unknown>>;
    let totalKept = 0;
    let totalSaved = 0;
    for (const r of shelfRows) {
      if (r.shelf === "kept") totalKept = Number(r.cnt ?? 0);
      else if (r.shelf === "saved") totalSaved = Number(r.cnt ?? 0);
    }

    const sourceRows = this.db
      .prepare(`
        SELECT COALESCE(source_app, source_platform) AS src, COUNT(*) AS cnt
        FROM engrams
        WHERE private = 0 AND redacted = 0 AND shelf = 'saved'
        GROUP BY src
        ORDER BY cnt DESC
      `)
      .all() as Array<Record<string, unknown>>;
    const bySource: Record<string, number> = {};
    for (const r of sourceRows) bySource[String(r.src)] = Number(r.cnt ?? 0);

    const projRows = this.db
      .prepare(`
        SELECT
          COALESCE(project_slug, '(unscoped)') AS slug,
          SUM(CASE WHEN shelf = 'kept' THEN 1 ELSE 0 END) AS kept,
          SUM(CASE WHEN shelf = 'saved' THEN 1 ELSE 0 END) AS saved,
          MAX(created_at) AS latest
        FROM engrams
        WHERE private = 0 AND redacted = 0
        GROUP BY slug
        ORDER BY latest DESC
        LIMIT 20
      `)
      .all() as Array<Record<string, unknown>>;

    const sessRows = this.db
      .prepare(`
        SELECT
          source_conversation_id AS sid,
          COALESCE(source_app, source_platform) AS src,
          MAX(project_slug) AS slug,
          COUNT(*) AS turns,
          MAX(created_at) AS last_at
        FROM engrams
        WHERE private = 0 AND redacted = 0 AND shelf = 'saved' AND source_conversation_id IS NOT NULL
        GROUP BY source_conversation_id, src
        ORDER BY last_at DESC
        LIMIT 20
      `)
      .all() as Array<Record<string, unknown>>;

    const toolRows = this.db
      .prepare(`
        SELECT content
        FROM engrams
        WHERE private = 0 AND redacted = 0 AND (author_role = 'other' OR tags_json LIKE '%"layer:tool"%')
      `)
      .all() as Array<Record<string, unknown>>;

    const toolCounts = new Map<string, { count: number; errors: number }>();
    for (const r of toolRows) {
      const text = String(r.content ?? "");
      const m = text.match(/^\[Tool:\s*([^\s\]]+)/i);
      const name = m ? m[1]! : "other";
      const cur = toolCounts.get(name) ?? { count: 0, errors: 0 };
      cur.count++;
      if (/\berror\b|\bfail(?:ed)?\b|\bexit\s+[1-9]/i.test(text)) cur.errors++;
      toolCounts.set(name, cur);
    }
    const topTools = [...toolCounts.entries()]
      .map(([tool, v]) => ({ tool, count: v.count, errors: v.errors }))
      .sort((a, b) => b.errors - a.errors || b.count - a.count);

    return {
      generated_at: new Date().toISOString(),
      total_kept: totalKept,
      total_saved: totalSaved,
      by_source: bySource,
      by_project: projRows.map((r) => ({
        project_slug: String(r.slug),
        kept: Number(r.kept ?? 0),
        saved: Number(r.saved ?? 0),
        latest: String(r.latest ?? ""),
      })),
      recent_sessions: sessRows.map((r) => ({
        session_id: String(r.sid),
        source_app: String(r.src),
        project_slug: r.slug ? String(r.slug) : null,
        turns: Number(r.turns ?? 0),
        last_at: String(r.last_at ?? ""),
      })),
      tool_total: toolRows.length,
      top_tools: topTools,
    };
  }

  getPublicEngram(engramId: string): Record<string, unknown> | null {
    const row = this.db
      .prepare("SELECT * FROM engrams WHERE engram_id = ? AND private = 0 AND redacted = 0")
      .get(engramId) as Record<string, unknown> | undefined;
    return row ?? null;
  }

  /**
   * The links in the records, then at most five learned ones, marked `inferred`: used together first, then about the same
   * thing. Learned links are never written to the ledger. Supports optional BFS depth (1..3).
   */
  getNeighbors(engramId: string, relation?: SynapseRelation, now?: number, depth = 1): GraphEdge[] {
    const maxDepth = Math.min(3, Math.max(1, Number.isFinite(depth) ? Math.trunc(depth) : 1));
    if (maxDepth === 1) {
      return this.getNeighborsOneHop(engramId, relation, now);
    }
    const visited = new Set<string>([engramId]);
    const edgeKeys = new Set<string>();
    const out: GraphEdge[] = [];
    let frontier: string[] = [engramId];
    for (let d = 0; d < maxDepth && frontier.length > 0; d++) {
      const nextFrontier: string[] = [];
      for (const nodeId of frontier) {
        for (const edge of this.getNeighborsOneHop(nodeId, relation, now)) {
          const key = `${edge.source_id}\0${edge.target_id}\0${edge.relation}`;
          if (!edgeKeys.has(key)) {
            edgeKeys.add(key);
            out.push(edge);
          }
          for (const end of [edge.source_id, edge.target_id]) {
            if (!visited.has(end)) {
              visited.add(end);
              nextFrontier.push(end);
            }
          }
        }
      }
      frontier = nextFrontier;
    }
    return out;
  }

  private getNeighborsOneHop(engramId: string, relation?: SynapseRelation, now?: number): GraphEdge[] {
    const written = this.getWrittenNeighbors(engramId, relation);
    if (relation && relation !== "inferred") return written;
    const seen = new Set([engramId, ...this.getWrittenNeighbors(engramId).flatMap((e) => [e.source_id, e.target_id])]);
    const learned: GraphEdge[] = [];
    for (const { engram_id, weight } of [...usedWith(this.db, engramId, MAX_LEARNED, now), ...alike(this.db, engramId, MAX_LEARNED * 2)]) {
      if (seen.has(engram_id) || learned.length === MAX_LEARNED) continue;
      seen.add(engram_id);
      learned.push({ source_id: engramId, target_id: engram_id, relation: "inferred", weight });
    }
    return [...written, ...learned];
  }

  getWrittenNeighbors(engramId: string, relation?: SynapseRelation): GraphEdge[] {
    const relClause = relation ? "AND s.relation = ?" : "";
    const params = relation ? [engramId, engramId, relation] : [engramId, engramId];
    const rows = this.db
      .prepare(`
        SELECT s.source_id, s.target_id, s.relation, s.weight
        FROM synapses s
        JOIN engrams e1 ON e1.engram_id = s.source_id AND e1.private = 0 AND e1.redacted = 0
        JOIN engrams e2 ON e2.engram_id = s.target_id AND e2.private = 0 AND e2.redacted = 0
        WHERE (s.source_id = ? OR s.target_id = ?) ${relClause}
      `)
      .all(...params) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      source_id: String(r.source_id),
      target_id: String(r.target_id),
      relation: r.relation as SynapseRelation,
      weight: Number(r.weight),
    }));
  }

  getSpineSnapshot(limit = 100, shelf: ShelfFilter = "kept"): SpineSnapshotResponse {
    const shelfClause = shelf === "all" ? "" : "AND shelf = ?";
    const countRow = (shelf === "all"
      ? this.db.prepare("SELECT COUNT(*) AS cnt FROM engrams WHERE private = 0 AND redacted = 0").get()
      : this.db.prepare("SELECT COUNT(*) AS cnt FROM engrams WHERE private = 0 AND redacted = 0 AND shelf = ?").get(shelf)) as Record<string, unknown>;
    const totalNodes = Number(countRow?.cnt ?? 0);

    const params: Array<string | number> = shelf === "all" ? [limit] : [shelf, limit];
    const rows = this.db
      .prepare(`
        SELECT engram_id, title, author_role, created_at, project_slug
        FROM engrams
        WHERE private = 0 AND redacted = 0 ${shelfClause}
        ORDER BY created_at ASC
        LIMIT ?
      `)
      .all(...params) as Array<Record<string, unknown>>;

    const idSet = new Set(rows.map((r) => String(r.engram_id)));
    const nodes: GraphNode[] = rows.map((r, idx) => ({
      engram_id: String(r.engram_id),
      title: String(r.title),
      author_role: r.author_role as AuthorRole,
      created_at: String(r.created_at),
      project_slug: r.project_slug ? String(r.project_slug) : null,
      spine_order: idx,
      branch_depth: r.author_role === "self" ? 0 : 1,
    }));

    const edgeRows = this.db
      .prepare("SELECT source_id, target_id, relation, weight FROM synapses")
      .all() as Array<Record<string, unknown>>;

    const edges: GraphEdge[] = edgeRows
      .filter((e) => idSet.has(String(e.source_id)) && idSet.has(String(e.target_id)))
      .map((e) => ({
        source_id: String(e.source_id),
        target_id: String(e.target_id),
        relation: e.relation as SynapseRelation,
        weight: Number(e.weight),
      }));

    return {
      schema_version: "1.2.0",
      shelf,
      generated_at: new Date().toISOString(),
      nodes,
      edges,
      total_nodes: totalNodes,
      truncated: totalNodes > nodes.length,
    };
  }

  // --- Folios ---
  saveFolio(folio: Folio): void {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO folios (folio_id, title, intent, project_slug, status, updated_at, export_path, payload_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        folio.folio_id,
        folio.title,
        folio.intent,
        folio.project_slug,
        folio.status,
        folio.updated_at,
        folio.export_path,
        JSON.stringify(folio),
      );
  }

  getFolio(folioIdOrSlug: string): Folio | null {
    const fid = folioIdOrSlug.startsWith("fol_") ? folioIdOrSlug : `fol_${folioIdOrSlug}`;
    const row = this.db.prepare("SELECT payload_json FROM folios WHERE folio_id = ?").get(fid) as Record<string, unknown> | undefined;
    return row ? (JSON.parse(String(row.payload_json)) as Folio) : null;
  }

  listFolios(): Folio[] {
    const rows = this.db.prepare("SELECT payload_json FROM folios ORDER BY updated_at DESC").all() as Array<Record<string, unknown>>;
    return rows.map((r) => JSON.parse(String(r.payload_json)) as Folio);
  }

  markFoliosStaleForProject(projectSlug: string): number {
    const rows = this.db
      .prepare("SELECT folio_id, payload_json FROM folios WHERE project_slug = ? AND status = 'fresh'")
      .all(projectSlug) as Array<Record<string, unknown>>;
    for (const r of rows) {
      const f = JSON.parse(String(r.payload_json)) as Folio;
      f.status = "stale";
      this.saveFolio(f);
    }
    return rows.length;
  }

  // --- Staged HITL Proposals ---
  saveProposal(p: Proposal): void {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO proposals (proposal_id, client_id, action, status, created_at, decision_note, decided_at, payload_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        p.proposal_id,
        p.client_id,
        p.action,
        p.status,
        p.created_at,
        p.decision_note ?? null,
        p.decided_at ?? null,
        JSON.stringify(p.payload),
      );
  }

  getProposal(proposalId: string): Proposal | null {
    const r = this.db.prepare("SELECT * FROM proposals WHERE proposal_id = ?").get(proposalId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      proposal_id: String(r.proposal_id),
      client_id: String(r.client_id),
      action: r.action as Proposal["action"],
      status: r.status as Proposal["status"],
      created_at: String(r.created_at),
      decision_note: r.decision_note ? String(r.decision_note) : null,
      decided_at: r.decided_at ? String(r.decided_at) : null,
      payload: JSON.parse(String(r.payload_json)) as Record<string, unknown>,
    };
  }

  updateProposalStatus(proposalId: string, status: "approved" | "rejected", note?: string | null): Proposal {
    const existing = this.getProposal(proposalId);
    if (!existing) throw new Error(`Proposal not found: ${proposalId}`);
    const updated: Proposal = {
      ...existing,
      status,
      decision_note: note ?? null,
      decided_at: new Date().toISOString(),
    };
    this.saveProposal(updated);
    return updated;
  }

  listProposals(status?: "pending" | "approved" | "rejected"): Proposal[] {
    const rows = status
      ? (this.db.prepare("SELECT * FROM proposals WHERE status = ? ORDER BY created_at DESC").all(status) as Array<Record<string, unknown>>)
      : (this.db.prepare("SELECT * FROM proposals ORDER BY created_at DESC").all() as Array<Record<string, unknown>>);
    return rows.map((r) => ({
      proposal_id: String(r.proposal_id),
      client_id: String(r.client_id),
      action: r.action as Proposal["action"],
      status: r.status as Proposal["status"],
      created_at: String(r.created_at),
      decision_note: r.decision_note ? String(r.decision_note) : null,
      decided_at: r.decided_at ? String(r.decided_at) : null,
      payload: JSON.parse(String(r.payload_json)) as Record<string, unknown>,
    }));
  }

  // --- Agent Audit ("Given to Agents") ---
  logAudit(entry: Omit<AuditEntry, "id">): void {
    this.db
      .prepare(`
        INSERT INTO agent_audit (timestamp, client_id, tier, tool_or_resource, allowed, reason, returned_ids_json)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        entry.timestamp,
        entry.client_id,
        entry.tier,
        entry.tool_or_resource,
        entry.allowed ? 1 : 0,
        entry.reason,
        JSON.stringify(entry.returned_ids),
      );
  }

  listAudit(limit = 100): AuditEntry[] {
    const rows = this.db
      .prepare("SELECT * FROM agent_audit ORDER BY id DESC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      timestamp: String(r.timestamp),
      client_id: String(r.client_id),
      tier: r.tier as PermissionTier,
      tool_or_resource: String(r.tool_or_resource),
      allowed: Boolean(r.allowed),
      reason: String(r.reason),
      returned_ids: JSON.parse(String(r.returned_ids_json)) as string[],
    }));
  }

  // --- Settings (Kill Switch & Client Permissions) ---
  getSetting(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as Record<string, unknown> | undefined;
    return row ? String(row.value) : null;
  }

  setSetting(key: string, value: string): void {
    this.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(key, value);
  }

  getReadingOff(): boolean {
    return this.getSetting("reading_off") === "true";
  }

  setReadingOff(off: boolean): void {
    this.setSetting("reading_off", off ? "true" : "false");
  }

  getWritingOff(): boolean {
    return this.getSetting("writing_off") === "true";
  }

  setWritingOff(off: boolean): void {
    this.setSetting("writing_off", off ? "true" : "false");
  }

  getCounts(): { total: number; public: number; private: number; redacted: number; folios: number; proposals: number } {
    const e = this.db
      .prepare(`
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN private = 0 AND redacted = 0 THEN 1 ELSE 0 END) AS pub,
          SUM(CASE WHEN private = 1 THEN 1 ELSE 0 END) AS priv,
          SUM(CASE WHEN redacted = 1 THEN 1 ELSE 0 END) AS red
        FROM engrams
      `)
      .get() as Record<string, unknown>;
    const f = this.db.prepare("SELECT COUNT(*) AS cnt FROM folios").get() as Record<string, unknown>;
    const p = this.db.prepare("SELECT COUNT(*) AS cnt FROM proposals WHERE status = 'pending'").get() as Record<string, unknown>;
    return {
      total: Number(e.total ?? 0),
      public: Number(e.pub ?? 0),
      private: Number(e.priv ?? 0),
      redacted: Number(e.red ?? 0),
      folios: Number(f.cnt ?? 0),
      proposals: Number(p.cnt ?? 0),
    };
  }
}
