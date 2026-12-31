import { HOLDERS_PER_SHINGLE, closest } from "../ingest/provenance.js";
import { cleanedInto } from "../ledger/store.js";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type {
  AuditEntry,
  AuthorRole,
  DestinationStatus,
  Engram,
  Folio,
  GraphEdge,
  GraphNode,
  PermissionTier,
  Proposal,
  SearchScope,
  Shelf,
  ShelfFilter,
  SpineSnapshotResponse,
  SynapseRelation,
} from "../types.js";
import {
  assignBrainPlacement,
  classifyOpenLoopBucket,
  computeMurrayWeight,
  computeNodeFlowMap,
  computeTractId,
  resolveSpaceAndSubproject,
} from "../brain-meta/index.js";
import type { PriorCandidateMeta, ProvenanceRecord, ShingleRow } from "../ingest/provenance.js";
import { deriveDisplayTitleForEngram } from "../ingest/titles.js";
import { alike, initLearning, strengthen, topicsOf, usedWith, type TopicGroup } from "./learning.js";
import {
  cosineInt8,
  cosineSimilarity,
  NullEmbeddingProvider,
  quantizeInt8,
  type EmbeddingProvider,
} from "./embeddings.js";
import { withoutSecrets } from "../secrets.js";
import { hasSystemReadmeFrontmatter } from "../workers/tier2-indexers.js";

export interface LearningFeedbackRow {
  id: number;
  engram_id: string | null;
  action: "pin" | "dismiss";
  scope: string;
  reason: string | null;
  ts: string;
}

const EXCLUDE_SYS_README_TAGS_SQL = (alias = "e") =>
  `lower(${alias}.tags_json) NOT LIKE '%"system:readme"%' AND lower(${alias}.tags_json) NOT LIKE '%"index:false"%'`;

const AI_OPS_TAG_MARKERS = [
  "layer:ai-session",
  "layer:tool",
  "layer:subagent",
  "layer:system-event",
  "synthetic:test",
] as const;

const PERSONAL_EXCLUDE_TAG_MARKERS = [
  ...AI_OPS_TAG_MARKERS,
  "origin:ai-drafted-pasted",
  "origin:external-pasted",
] as const;

// Router rows count as AI-ops ONLY when on shelf='saved' OR explicitly tagged as AI-ops/synthetic.
// Legitimate shelf='kept' memory_save captures stay visible in personal / recent_self.
const ROUTER_AI_OPS_SQL = (alias = "e") =>
  `((lower(COALESCE(${alias}.source_app, '')) = 'astral-router' OR lower(${alias}.tags_json) LIKE '%"source:astral-router"%') AND ${alias}.shelf = 'saved')`;

const PERSONAL_EXCLUDE_TAGS_SQL = (alias = "e") =>
  `${PERSONAL_EXCLUDE_TAG_MARKERS.map((t) => `lower(${alias}.tags_json) NOT LIKE '%"${t}"%'`).join(" AND ")} AND NOT ${ROUTER_AI_OPS_SQL(alias)}`;

const AI_OPS_MATCH_SQL = (alias = "e") =>
  `(${AI_OPS_TAG_MARKERS.map((t) => `lower(${alias}.tags_json) LIKE '%"${t}"%'`).join(" OR ")} OR ${ROUTER_AI_OPS_SQL(alias)})`;

const PERSONAL_SCOPE_EXCLUDE_SQL = (alias = "e") =>
  `${AI_OPS_TAG_MARKERS.map((t) => `lower(${alias}.tags_json) NOT LIKE '%"${t}"%'`).join(" AND ")} AND NOT ${ROUTER_AI_OPS_SQL(alias)}`;

function hasSystemReadmeTag(tags: readonly string[] | string | null | undefined): boolean {
  if (!tags) return false;
  if (typeof tags === "string") {
    const low = tags.toLowerCase();
    return low.includes('"system:readme"') || low.includes('"index:false"');
  }
  return tags.some((t) => {
    const low = t.toLowerCase();
    return low === "system:readme" || low === "index:false";
  });
}

export interface HybridSearchInt8Options {
  modelId?: string;
  queryVector?: Float32Array | null;
  shelf?: ShelfFilter;
  limit?: number;
  authorRole?: AuthorRole;
  projectSlug?: string;
  sourceApp?: string;
  tag?: string;
  includeTools?: boolean;
  includeSubagents?: boolean;
  includeSystemReadmes?: boolean;
  mode?: "auto" | "hybrid" | "off";
  ftsCandidates?: number;
  minVectorCosine?: number;
  from?: string;
  to?: string;
}

export interface SyncMetaRow {
  engram_id: string;
  intent: string;
  domain: string | null;
  project_slug: string | null;
  tags: string[];
  language_bucket: "en" | "tl-mixed";
  top1: number;
  margin: number;
  abstained: boolean;
  inferred_synapses: Array<{ target_id: string; weight: number }>;
  provenance: "auto-onnx" | "auto-rules" | "cloud-ai";
  model_id: string;
  ts: string;
}

export interface EngramVectorRow {
  engram_id: string;
  model_id: string;
  dims: number;
  quant: Int8Array;
  scale: number;
  updated_at: string;
}

export interface SearchQuery {
  query: string;
  author_role?: AuthorRole;
  shelf?: ShelfFilter;
  scope?: SearchScope;
  project_slug?: string;
  source_app?: string;
  tag?: string;
  include_tools?: boolean;
  include_subagents?: boolean;
  include_system_readmes?: boolean;
  mode?: "compact" | "full";
  from?: string;
  to?: string;
  limit?: number;
}

export interface SearchHit {
  engram_id: string;
  title: string;
  display_title?: string;
  space_name?: string;
  subproject?: string | null;
  snippet: string;
  author_role: AuthorRole;
  shelf: Shelf;
  source_platform: string;
  source_app?: string | null;
  created_at: string;
  project_slug: string | null;
  pasted_mixed: boolean;
  score: number;
  origin?: string | null;
  prompt_lineage_id?: string | null;
  human_delta?: string | null;
  reused_count?: number;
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
  /** Rebuild-preserved metadata flags (e.g. redact_names_on_read, client destination_status). */
  meta?: Record<string, string>;
  /** Learned from use, so it cannot be worked out again. Missing in archives made before it existed. */
  bonds?: Array<{ a: string; b: string; weight: number; used_at: number }>;
}

/** Links the index suggests beside the ones in the records. */
const MAX_LEARNED = 5;
const SEARCH_CACHE_MAX = 128;
const DIGEST_TOOL_LIMIT = 5000;

export class CortexIndex {
  private readonly db: DatabaseSync;
  private embeddingProvider: EmbeddingProvider;
  private txDepth = 0;
  private writeVersion = 0;
  private readonly searchCache = new Map<string, { version: number; hits: SearchHit[] }>();
  private digestCache: { version: number; stats: DigestStats } | null = null;

  // Cached hot prepared statements (initialized after schema setup)
  private stmtHasIdemp!: StatementSync;
  private stmtExistsEngram!: StatementSync;
  /** The row of `fts_human` written last. Finding a row there by its ID reads the whole table; by its number it does not. */
  private lastHuman: { id: string; row: number | bigint } | null = null;
  private stmtUpsertEngram!: StatementSync;
  private stmtDelFts!: StatementSync;
  private stmtDelFtsHuman!: StatementSync;
  private stmtDelFtsAi!: StatementSync;
  private stmtInsFts!: StatementSync;
  private stmtInsFtsHuman!: StatementSync;
  private stmtInsFtsAi!: StatementSync;
  private stmtInsSynapse!: StatementSync;
  private stmtGetLatestSession!: StatementSync;
  private stmtGetCitationMeta!: StatementSync;
  private stmtListRecentSavedAll!: StatementSync;
  private stmtListRecentSavedProj!: StatementSync;

  constructor(dbPath: string, embeddingProvider: EmbeddingProvider = new NullEmbeddingProvider()) {
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.embeddingProvider = embeddingProvider;
    try {
      this.db.exec("PRAGMA busy_timeout = 5000;");
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA synchronous = NORMAL;");
      this.db.exec("PRAGMA temp_store = MEMORY;");
      this.db.exec("PRAGMA cache_size = -64000;");
      this.db.exec("PRAGMA mmap_size = 268435456;");
      this.db.exec("PRAGMA wal_autocheckpoint = 1000;");
      this.db.exec("PRAGMA foreign_keys = ON;");
      this.initSchema();
      this.prepareHotStatements();
    } catch (err) {
      // Let go of a damaged file, or Windows will not allow it to be set aside.
      this.db.close();
      throw err;
    }
  }

  private invalidateCaches(): void {
    this.writeVersion++;
    this.searchCache.clear();
    this.digestCache = null;
  }

  getCacheStats(): { write_version: number; search_cache_entries: number; digest_cached: boolean } {
    return {
      write_version: this.writeVersion,
      search_cache_entries: this.searchCache.size,
      digest_cached: this.digestCache !== null,
    };
  }

  private prepareHotStatements(): void {
    this.stmtHasIdemp = this.db.prepare("SELECT engram_id FROM engrams WHERE idempotency_key = ?");
    this.stmtExistsEngram = this.db.prepare("SELECT 1 FROM engrams WHERE engram_id = ?");
    this.stmtUpsertEngram = this.db.prepare(`
      INSERT INTO engrams (
        engram_id, created_at, author_role, shelf, source_platform, source_app,
        source_conversation_id, idempotency_key, title, content, redacted, private,
        pasted_mixed, word_count, tags_json, project_slug, version_of, payload_hash, envelope_hash,
        is_system_readme, display_title, space_name, subproject
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(engram_id) DO UPDATE SET
        title = excluded.title,
        content = excluded.content,
        redacted = excluded.redacted,
        private = excluded.private,
        shelf = excluded.shelf,
        tags_json = excluded.tags_json,
        project_slug = excluded.project_slug,
        is_system_readme = excluded.is_system_readme,
        source_app = excluded.source_app,
        source_conversation_id = excluded.source_conversation_id,
        display_title = COALESCE(excluded.display_title, engrams.display_title),
        space_name = COALESCE(excluded.space_name, engrams.space_name),
        subproject = excluded.subproject
    `);
    this.stmtDelFts = this.db.prepare("DELETE FROM engrams_fts WHERE engram_id = ?");
    this.stmtDelFtsHuman = this.db.prepare("DELETE FROM fts_human WHERE engram_id = ?");
    this.stmtDelFtsAi = this.db.prepare("DELETE FROM fts_ai WHERE engram_id = ?");
    this.stmtInsFts = this.db.prepare("INSERT INTO engrams_fts (engram_id, title, content, tags) VALUES (?, ?, ?, ?)");
    this.stmtInsFtsHuman = this.db.prepare("INSERT INTO fts_human (engram_id, title, content, tags) VALUES (?, ?, ?, ?)");
    this.stmtInsFtsAi = this.db.prepare("INSERT INTO fts_ai (engram_id, title, content, tags) VALUES (?, ?, ?, ?)");
    this.stmtInsSynapse = this.db.prepare("INSERT OR REPLACE INTO synapses (source_id, target_id, relation, weight) VALUES (?, ?, ?, ?)");
    this.stmtGetLatestSession = this.db.prepare(`
      SELECT engram_id
      FROM engrams
      WHERE source_conversation_id = ? AND private = 0 AND redacted = 0
      ORDER BY created_at DESC
      LIMIT 1
    `);
    this.stmtGetCitationMeta = this.db.prepare(`
      SELECT e.engram_id, e.author_role, e.private, e.redacted, e.tags_json, p.origin, p.pasted_mixed_override
      FROM engrams e
      LEFT JOIN engram_provenance p ON p.engram_id = e.engram_id
      WHERE e.engram_id = ?
    `);
    this.stmtListRecentSavedAll = this.db.prepare(`
      SELECT engram_id, project_slug, author_role, created_at, COALESCE(substr(content, 1, 100), '') AS snippet
      FROM engrams
      WHERE private = 0 AND redacted = 0 AND shelf = 'saved' AND author_role != 'other' AND tags_json NOT LIKE '%"layer:tool"%'
      ORDER BY created_at DESC
      LIMIT ?
    `);
    this.stmtListRecentSavedProj = this.db.prepare(`
      SELECT engram_id, project_slug, author_role, created_at, COALESCE(substr(content, 1, 100), '') AS snippet
      FROM engrams
      WHERE private = 0 AND redacted = 0 AND shelf = 'saved' AND author_role != 'other' AND tags_json NOT LIKE '%"layer:tool"%' AND project_slug = ?
      ORDER BY created_at DESC
      LIMIT ?
    `);
  }

  /** Executes a batch inside a single BEGIN IMMEDIATE transaction (re-entrant safe). */
  withTransaction<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    this.db.exec("BEGIN IMMEDIATE;");
    this.txDepth++;
    try {
      const result = fn();
      this.db.exec("COMMIT;");
      return result;
    } catch (err) {
      try { this.db.exec("ROLLBACK;"); } catch { /* ignore */ }
      throw err;
    } finally {
      this.txDepth--;
    }
  }

  quickCheck(): { ok: boolean; details: string[] } {
    const rows = this.db.prepare("PRAGMA quick_check;").all() as Array<Record<string, unknown>>;
    const details = rows.map((r) => String(Object.values(r)[0] ?? ""));
    return { ok: details.length === 1 && details[0] === "ok", details };
  }

  walCheckpoint(mode: "PASSIVE" | "TRUNCATE" = "PASSIVE"): { busy: number; log: number; checkpointed: number } {
    const row = this.db.prepare(`PRAGMA wal_checkpoint(${mode});`).get() as Record<string, unknown> | undefined;
    return {
      busy: Number(row?.busy ?? 0),
      log: Number(row?.log ?? 0),
      checkpointed: Number(row?.checkpointed ?? 0),
    };
  }

  getPragmaSnapshot(): Record<string, unknown> {
    const readOne = (sql: string) => {
      const r = this.db.prepare(sql).get() as Record<string, unknown> | undefined;
      return r ? Object.values(r)[0] : null;
    };
    return {
      journal_mode: readOne("PRAGMA journal_mode;"),
      synchronous: readOne("PRAGMA synchronous;"),
      temp_store: readOne("PRAGMA temp_store;"),
      cache_size: readOne("PRAGMA cache_size;"),
      mmap_size: readOne("PRAGMA mmap_size;"),
      wal_autocheckpoint: readOne("PRAGMA wal_autocheckpoint;"),
      busy_timeout: readOne("PRAGMA busy_timeout;"),
    };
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
        envelope_hash TEXT NOT NULL,
        is_system_readme INTEGER NOT NULL DEFAULT 0,
        display_title TEXT,
        space_name TEXT,
        subproject TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_engrams_created_at ON engrams(created_at);
      CREATE INDEX IF NOT EXISTS idx_engrams_project_role ON engrams(project_slug, author_role, source_platform);
      CREATE INDEX IF NOT EXISTS idx_engrams_visibility ON engrams(private, redacted);
      CREATE INDEX IF NOT EXISTS idx_engrams_session_created ON engrams(source_conversation_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_engrams_shelf_proj_created ON engrams(shelf, project_slug, created_at DESC);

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

      CREATE TABLE IF NOT EXISTS engram_vectors (
        engram_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        dims INTEGER NOT NULL,
        quant_int8 BLOB NOT NULL,
        scale REAL NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (engram_id, model_id)
      );
      CREATE INDEX IF NOT EXISTS idx_engram_vectors_model ON engram_vectors(model_id);

      CREATE TABLE IF NOT EXISTS sync_meta (
        engram_id TEXT PRIMARY KEY,
        intent TEXT NOT NULL,
        domain TEXT,
        project_slug TEXT,
        tags_json TEXT NOT NULL DEFAULT '[]',
        language_bucket TEXT NOT NULL,
        top1 REAL NOT NULL DEFAULT 0,
        margin REAL NOT NULL DEFAULT 0,
        abstained INTEGER NOT NULL DEFAULT 0,
        inferred_synapses_json TEXT NOT NULL DEFAULT '[]',
        provenance TEXT NOT NULL,
        model_id TEXT NOT NULL,
        ts TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sync_meta_intent ON sync_meta(intent);
      CREATE INDEX IF NOT EXISTS idx_sync_meta_domain ON sync_meta(domain);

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
        person_said TEXT,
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
        returned_ids_json TEXT NOT NULL,
        destination_status TEXT NOT NULL DEFAULT 'local'
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS shingle_keys (
        shingle_hash TEXT NOT NULL,
        engram_id TEXT NOT NULL,
        author_role TEXT NOT NULL,
        created_at TEXT NOT NULL,
        n INTEGER NOT NULL DEFAULT 5,
        PRIMARY KEY (shingle_hash, engram_id)
      ) WITHOUT ROWID;
      -- An older index has its lookup rows in engram_shingles. Nothing here reads or builds on it: see dropOldLookupRows.
      CREATE INDEX IF NOT EXISTS idx_shingle_keys_engram ON shingle_keys(engram_id);

      CREATE TABLE IF NOT EXISTS engram_provenance (
        engram_id TEXT PRIMARY KEY,
        origin TEXT NOT NULL,
        prompt_lineage_id TEXT,
        canonical_origin_id TEXT,
        human_delta TEXT,
        pasted_mixed_override INTEGER NOT NULL DEFAULT 0,
        boost_multiplier REAL NOT NULL DEFAULT 1.0,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_engram_provenance_origin ON engram_provenance(origin);
      CREATE INDEX IF NOT EXISTS idx_engram_provenance_lineage ON engram_provenance(prompt_lineage_id);

      CREATE VIRTUAL TABLE IF NOT EXISTS fts_human_delta USING fts5(
        engram_id UNINDEXED,
        human_delta,
        tokenize = 'porter unicode61'
      );

      CREATE TABLE IF NOT EXISTS learning_feedback (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        engram_id TEXT,
        action TEXT NOT NULL CHECK (action IN ('pin', 'dismiss')),
        scope TEXT NOT NULL DEFAULT 'tagger',
        reason TEXT,
        ts TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_learning_feedback_scope_ts ON learning_feedback(scope, ts DESC);
    `);
    this.ensureV11Columns();
    initLearning(this.db);
    this.backfillDualFtsIfNeeded();
  }

  private backfillDualFtsIfNeeded(): void {
    const countOf = (sql: string) =>
      Number((this.db.prepare(sql).get() as { c?: number } | undefined)?.c ?? 0);
    // P1-1: Respect provenance + pasted tags so fts_human never restores raw pasted AI/external text on restart.
    const expectedHumanSql = `
      FROM engrams e
      LEFT JOIN engram_provenance p ON p.engram_id = e.engram_id
      WHERE e.author_role = 'self' AND e.private = 0 AND e.redacted = 0 AND e.content IS NOT NULL
        AND NOT (
          (
            p.origin IN ('origin:ai-drafted-pasted', 'origin:external-pasted')
            OR (
              p.engram_id IS NULL
              AND (lower(e.tags_json) LIKE '%"origin:ai-drafted-pasted"%' OR lower(e.tags_json) LIKE '%"origin:external-pasted"%')
            )
          )
          AND (p.human_delta IS NULL OR trim(p.human_delta) = '')
        )
    `;
    const expectedHuman = countOf(`SELECT COUNT(*) AS c ${expectedHumanSql}`);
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
          SELECT e.engram_id, e.title, COALESCE(NULLIF(p.human_delta, ''), e.content),
            COALESCE((SELECT group_concat(value, ' ') FROM json_each(e.tags_json)), '')
          ${expectedHumanSql}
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
    if (!names.has("is_system_readme")) {
      this.db.exec("ALTER TABLE engrams ADD COLUMN is_system_readme INTEGER NOT NULL DEFAULT 0;");
      const existingRows = this.db
        .prepare("SELECT engram_id, content, tags_json FROM engrams")
        .all() as Array<{ engram_id?: string; content?: string | null; tags_json?: string }>;
      const markStmt = this.db.prepare("UPDATE engrams SET is_system_readme = 1 WHERE engram_id = ?");
      for (const row of existingRows) {
        if (row.engram_id && (hasSystemReadmeTag(row.tags_json) || hasSystemReadmeFrontmatter(row.content))) {
          markStmt.run(row.engram_id);
        }
      }
    }
    if (!names.has("display_title")) {
      this.db.exec("ALTER TABLE engrams ADD COLUMN display_title TEXT;");
    }
    if (!names.has("space_name")) {
      this.db.exec("ALTER TABLE engrams ADD COLUMN space_name TEXT;");
    }
    if (!names.has("subproject")) {
      this.db.exec("ALTER TABLE engrams ADD COLUMN subproject TEXT;");
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_engrams_shelf ON engrams(shelf, private, redacted);");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_engrams_sys_readme ON engrams(is_system_readme);");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_engrams_space_name ON engrams(space_name);");
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_engrams_idempotency ON engrams(idempotency_key) WHERE idempotency_key IS NOT NULL;");

    const pCols = this.db.prepare("PRAGMA table_info(proposals)").all() as Array<Record<string, unknown>>;
    const pNames = new Set(pCols.map((c) => String(c.name)));
    if (!pNames.has("decision_note")) {
      this.db.exec("ALTER TABLE proposals ADD COLUMN decision_note TEXT;");
    }
    if (!pNames.has("decided_at")) {
      this.db.exec("ALTER TABLE proposals ADD COLUMN decided_at TEXT;");
    }
    if (!pNames.has("person_said")) {
      this.db.exec("ALTER TABLE proposals ADD COLUMN person_said TEXT;");
    }

    const aCols = this.db.prepare("PRAGMA table_info(agent_audit)").all() as Array<Record<string, unknown>>;
    const aNames = new Set(aCols.map((c) => String(c.name)));
    if (!aNames.has("destination_status")) {
      this.db.exec("ALTER TABLE agent_audit ADD COLUMN destination_status TEXT NOT NULL DEFAULT 'local';");
    }
  }

  exportState(): IndexState {
    const settings = this.db.prepare("SELECT key, value FROM settings").all() as Array<Record<string, unknown>>;
    const meta = this.db.prepare("SELECT key, value FROM meta").all() as Array<Record<string, unknown>>;
    return {
      folios: this.listFolios(),
      proposals: this.listProposals(),
      audit: this.listAudit(Number.MAX_SAFE_INTEGER).reverse().map(({ id: _id, ...entry }) => entry),
      settings: Object.fromEntries(settings.map((r) => [String(r.key), String(r.value)])),
      meta: Object.fromEntries(meta.map((r) => [String(r.key), String(r.value)])),
      bonds: this.listBonds(),
    };
  }

  listBonds(): NonNullable<IndexState["bonds"]> {
    return this.db.prepare("SELECT a, b, weight, used_at FROM bonds").all() as unknown as NonNullable<IndexState["bonds"]>;
  }

  /** The role, flags and tags the index holds, which can say more than the ledger: tags added later live only here. */
  listRecordMarks(ids?: string[]): Map<string, { author_role: string; private: boolean; redacted: boolean; tags: unknown; project_slug: string | null }> {
    const rows = this.db
      .prepare(`SELECT engram_id, author_role, private, redacted, tags_json, project_slug FROM engrams${ids ? " WHERE engram_id IN (SELECT value FROM json_each(?))" : ""}`)
      .all(...(ids ? [JSON.stringify(ids)] : [])) as Array<Record<string, unknown>>;
    return new Map(rows.map((r) => [String(r.engram_id), {
      author_role: String(r.author_role),
      private: r.private !== 0,
      redacted: r.redacted !== 0,
      tags: JSON.parse(String(r.tags_json ?? "[]")) as unknown,
      project_slug: r.project_slug === null ? null : String(r.project_slug),
    }]));
  }

  /** Replaces the searchable records with the ledger's, and optionally the state beside them, in one step. */
  rebuild(engrams: Engram[], state?: IndexState): void {
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const next = state ?? this.exportState();
      // H-4: Snapshot provenance for incoming non-private/non-redacted engrams before wiping tables,
      // so rebuild() never drops origin:ai-drafted-pasted blocking or re-contaminates fts_human.
      const incomingVisibleIds = new Set(
        engrams.filter((e) => !e.private && !e.redacted).map((e) => e.engram_id),
      );
      const savedProvRows = this.db
        .prepare("SELECT * FROM engram_provenance")
        .all() as Array<Record<string, unknown>>;
      const preservedProvenance: ProvenanceRecord[] = [];
      for (const r of savedProvRows) {
        const id = String(r.engram_id);
        if (!incomingVisibleIds.has(id)) continue;
        preservedProvenance.push({
          engram_id: id,
          origin: String(r.origin) as ProvenanceRecord["origin"],
          prompt_lineage_id: r.prompt_lineage_id ? String(r.prompt_lineage_id) : null,
          canonical_origin_id: r.canonical_origin_id ? String(r.canonical_origin_id) : null,
          human_delta: r.human_delta ? String(r.human_delta) : null,
          pasted_mixed_override: Boolean(r.pasted_mixed_override),
          boost_multiplier: Number(r.boost_multiplier ?? 1.0),
          updated_at: String(r.updated_at),
        });
      }

      this.db.exec("DELETE FROM engrams; DELETE FROM engrams_fts; DELETE FROM fts_human; DELETE FROM fts_ai; DELETE FROM fts_human_delta; DELETE FROM engram_provenance; DELETE FROM shingle_keys; DELETE FROM synapses;");
      for (const e of engrams) this.indexEngram(e);
      for (const prov of preservedProvenance) this.upsertProvenance(prov);
      this.db.exec("DELETE FROM embeddings WHERE engram_id NOT IN (SELECT engram_id FROM engrams WHERE private = 0 AND redacted = 0 AND is_system_readme = 0);");
      this.db.exec("DELETE FROM engram_vectors WHERE engram_id NOT IN (SELECT engram_id FROM engrams WHERE private = 0 AND redacted = 0 AND is_system_readme = 0 AND lower(tags_json) NOT LIKE '%\"layer:tool\"%');");
      this.db.exec("DELETE FROM sync_meta WHERE engram_id NOT IN (SELECT engram_id FROM engrams WHERE private = 0 AND redacted = 0 AND is_system_readme = 0);");
      if (state) this.db.exec("DELETE FROM folios;");
      // Folios last: indexing their project's records marks them stale.
      for (const f of next.folios) this.saveFolio(f);
      if (state) {
        this.db.exec("DELETE FROM proposals; DELETE FROM agent_audit; DELETE FROM settings; DELETE FROM meta;");
        for (const p of state.proposals) this.saveProposal(p);
        for (const a of state.audit) this.logAudit(a);
        for (const [k, v] of Object.entries(state.settings)) this.setSetting(k, v);
        for (const [k, v] of Object.entries(state.meta ?? {})) this.setMeta(k, v);
        this.db.exec("DELETE FROM bonds;");
        const bond = this.db.prepare("INSERT OR REPLACE INTO bonds (a, b, weight, used_at) VALUES (?, ?, ?, ?)");
        for (const b of state.bonds ?? []) bond.run(b.a, b.b, b.weight, b.used_at);
      }
      this.repoint(cleanedInto(engrams));
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
  }

  hasIdempotencyKey(key: string): string | null {
    const row = this.stmtHasIdemp.get(key) as Record<string, unknown> | undefined;
    return row ? String(row.engram_id) : null;
  }

  indexEngram(engram: Engram): void {
    // What is shown and searched comes from here. A record can be in the ledger with a key in it (an older build, a
    // restore, one carried from another home): the ledger's bytes seal its chain and stay, and the index gets none of it.
    engram = {
      ...engram,
      ...withoutSecrets({ title: engram.title, content: engram.content, tags: engram.tags, project_slug: engram.project_slug, source_app: engram.source_app, source_conversation_id: engram.source_conversation_id }),
    };
    const known = this.stmtExistsEngram.get(engram.engram_id);
    const content = engram.redacted ? null : engram.content;
    const trimmedTags = engram.tags.map((t) => t.trim()).filter(Boolean);
    const trimmedSourceApp = typeof engram.source_app === "string" ? engram.source_app.trim() : (engram.source_app ?? null);
    const isSystemReadme = hasSystemReadmeTag(trimmedTags) || hasSystemReadmeFrontmatter(content);
    const displayTitle = deriveDisplayTitleForEngram({
      title: engram.title,
      content,
      source_app: trimmedSourceApp,
      source_platform: engram.source_platform,
      created_at: engram.created_at,
    });
    const { space_name: spaceName, subproject } = resolveSpaceAndSubproject({
      project_slug: engram.project_slug,
      title: displayTitle,
      content,
      tags: trimmedTags,
      shelf: engram.shelf ?? "kept",
    });
    this.stmtUpsertEngram.run(
      engram.engram_id,
      engram.created_at,
      engram.author_role,
      engram.shelf ?? "kept",
      engram.source_platform,
      trimmedSourceApp,
      engram.source_conversation_id,
      engram.idempotency_key ?? null,
      engram.title,
      content,
      engram.redacted ? 1 : 0,
      engram.private ? 1 : 0,
      engram.pasted_mixed ? 1 : 0,
      engram.word_count,
      JSON.stringify(trimmedTags),
      engram.project_slug,
      engram.version_of,
      engram.crypto.payload_hash,
      engram.crypto.envelope_hash,
      isSystemReadme ? 1 : 0,
      displayTitle,
      spaceName,
      subproject,
    );

    // Keep FTS5 and vector/sync_meta caches strictly free of redacted, private, layer:tool, or system_readme payloads.
    const isTool = trimmedTags.some((t) => t.toLowerCase() === "layer:tool");
    const isPastedOriginTag = trimmedTags.some((t) => {
      const low = t.toLowerCase();
      return low === "origin:ai-drafted-pasted" || low === "origin:external-pasted";
    });
    if (engram.redacted || engram.private || isTool || isSystemReadme) {
      this.db.prepare("DELETE FROM engram_vectors WHERE engram_id = ?").run(engram.engram_id);
      this.db.prepare("DELETE FROM embeddings WHERE engram_id = ?").run(engram.engram_id);
      if (engram.redacted || engram.private || isSystemReadme) {
        this.db.prepare("DELETE FROM sync_meta WHERE engram_id = ?").run(engram.engram_id);
      }
    }
    if (known) {
      this.stmtDelFts.run(engram.engram_id);
      this.stmtDelFtsHuman.run(engram.engram_id);
      this.stmtDelFtsAi.run(engram.engram_id);
    }
    if (!engram.redacted && !engram.private && engram.content !== null) {
      const tagStr = trimmedTags.join(" ");
      this.stmtInsFts.run(engram.engram_id, engram.title, engram.content, tagStr);
      if (engram.author_role === "self" && !isPastedOriginTag) {
        this.insertHuman(engram.engram_id, engram.title, engram.content, tagStr);
      } else if (engram.author_role === "ai") {
        this.stmtInsFtsAi.run(engram.engram_id, engram.title, engram.content, tagStr);
      }
    }

    for (const s of engram.synapses) {
      this.stmtInsSynapse.run(engram.engram_id, s.target_id, s.relation, s.weight);
    }

    // Deterministically mark any Folio linked to this project_slug as stale ONLY for shelf === "kept".
    // Auto-ingested shelf === "saved" session turns stay linked without spamming stale alerts on human Folios.
    if (engram.project_slug && (engram.shelf ?? "kept") === "kept") {
      this.markFoliosStaleForProject(engram.project_slug);
    }
    this.invalidateCaches();
  }

  async indexEmbeddingIfAvailable(engram: Engram): Promise<boolean> {
    if (
      engram.redacted ||
      engram.private ||
      !engram.content ||
      hasSystemReadmeTag(engram.tags) ||
      hasSystemReadmeFrontmatter(engram.content)
    ) {
      return false;
    }
    const vec = await this.embeddingProvider.embed(`${engram.title}\n${engram.content}`);
    if (!vec) return false;
    const blob = Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
    this.db
      .prepare("INSERT OR REPLACE INTO embeddings (engram_id, backend, vector_blob) VALUES (?, ?, ?)")
      .run(engram.engram_id, this.embeddingProvider.backend, blob);
    return true;
  }

  /**
   * The lookup table as a build at 0f9dfd4 made it. It is told by its exact form, so that a table of the same name that
   * some other build wrote is left alone.
   */
  private hasOldShingles(): boolean {
    const row = this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'engram_shingles'").get() as { sql?: string } | undefined;
    return row?.sql?.replace(/\s+/g, " ") === "CREATE TABLE engram_shingles ( shingle_hash TEXT NOT NULL, engram_id TEXT NOT NULL, author_role TEXT NOT NULL, created_at TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 5, PRIMARY KEY (shingle_hash, engram_id) )";
  }

  /** Whether that table is still to be dropped. It is dropped once: one that comes back afterwards stays. */
  oldLookupRowsToDrop(): boolean {
    return !this.getMeta("old_lookup_dropped") && this.hasOldShingles();
  }

  /** One statement: 6 s for 16 million rows. The freed pages are used again; the file gets smaller when compacted. */
  dropOldLookupRows(): void {
    this.withTransaction(() => {
      // Asked again under the lock: another program may just have done it.
      if (!this.oldLookupRowsToDrop()) return;
      this.db.exec("DROP TABLE engram_shingles;");
      this.setMeta("old_lookup_dropped", new Date().toISOString());
    });
  }

  /** Gives the disk back. It holds up every save for as long as it takes. */
  compact(): void {
    this.db.exec("VACUUM;");
  }

  markRedacted(engramId: string): void {
    this.db.prepare("UPDATE engrams SET content = NULL, display_title = NULL, redacted = 1 WHERE engram_id = ?").run(engramId);
    this.stmtDelFts.run(engramId);
    this.stmtDelFtsHuman.run(engramId);
    this.stmtDelFtsAi.run(engramId);
    this.db.prepare("DELETE FROM fts_human_delta WHERE engram_id = ?").run(engramId);
    this.db.prepare("DELETE FROM engram_provenance WHERE engram_id = ?").run(engramId);
    this.db.prepare("DELETE FROM shingle_keys WHERE engram_id = ?").run(engramId);
    // Hashes of its words, so they go with it.
    if (this.hasOldShingles()) this.db.prepare("DELETE FROM engram_shingles WHERE engram_id = ?").run(engramId);
    this.db.prepare("DELETE FROM embeddings WHERE engram_id = ?").run(engramId);
    this.db.prepare("DELETE FROM engram_vectors WHERE engram_id = ?").run(engramId);
    this.db.prepare("DELETE FROM sync_meta WHERE engram_id = ?").run(engramId);
    this.db.prepare("DELETE FROM bonds WHERE a = ?1 OR b = ?1").run(engramId);
    this.invalidateCaches();
  }

  /** Links and bonds of a record that a cleaned copy replaced name the copy. */
  repoint(moved: ReadonlyMap<string, string>): void {
    if (!moved.size) return;
    const source = this.db.prepare("UPDATE OR REPLACE synapses SET source_id = ? WHERE source_id = ?");
    const target = this.db.prepare("UPDATE OR REPLACE synapses SET target_id = ? WHERE target_id = ?");
    const bondsOf = this.db.prepare("SELECT a, b, weight, used_at FROM bonds WHERE a = ?1 OR b = ?1");
    const drop = this.db.prepare("DELETE FROM bonds WHERE a = ? AND b = ?");
    const keep = this.db.prepare("INSERT OR REPLACE INTO bonds (a, b, weight, used_at) VALUES (?, ?, ?, ?)");
    for (const [old, now] of moved) {
      source.run(now, old);
      target.run(now, old);
      for (const bond of bondsOf.all(old) as Array<{ a: string; b: string; weight: number; used_at: number }>) {
        drop.run(bond.a, bond.b);
        const other = bond.a === old ? bond.b : bond.a;
        const [a, b] = [now, moved.get(other) ?? other].sort() as [string, string];
        if (a !== b) keep.run(a, b, bond.weight, bond.used_at);
      }
    }
  }

  /**
   * Deleted text stays in the file until its space is used again, and its words in the search tables until they are
   * merged. This merges them and writes the file anew. False when another process has the index open for writing: then
   * it has to be run again.
   */
  wipeDeleted(): boolean {
    try {
      for (const table of ["engrams_fts", "fts_human", "fts_ai"]) this.db.exec(`INSERT INTO ${table}(${table}) VALUES('optimize');`);
      this.db.exec("VACUUM;");
      const done = this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as Record<string, unknown> | undefined;
      return Number(done?.busy ?? 1) === 0;
    } catch {
      return false;
    }
  }

  /** Dual-layer FTS5 search directly targeting `fts_human` or `fts_ai`. */
  searchLayer(
    layer: "human" | "ai",
    query: string,
    limit = 20,
    opts?: { includeSystemReadmes?: boolean },
  ): Array<{ engram_id: string; title: string; snippet: string; score: number }> {
    const safeQuery = query
      .replace(/["*^():]/g, " ")
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((t) => `"${t}"`)
      .join(" OR ");
    if (!safeQuery) return [];
    const table = layer === "human" ? "fts_human" : "fts_ai";
    const includeSys = opts?.includeSystemReadmes === true;
    const sysClause = includeSys ? "" : `AND e.is_system_readme = 0 AND ${EXCLUDE_SYS_README_TAGS_SQL("e")}`;
    const rows = this.db
      .prepare(`
        SELECT f.engram_id, f.title, substr(f.content, 1, 160) AS snippet, (-bm25(${table}, 0.0, 5.0, 1.0, 2.0)) AS score
        FROM ${table} f
        JOIN engrams e ON e.engram_id = f.engram_id
        WHERE ${table} MATCH ? AND e.private = 0 AND e.redacted = 0 ${sysClause}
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
    const merged = [...new Set([...existing, ...withoutSecrets(newTags).map((t) => t.trim().toLowerCase()).filter(Boolean)])];
    const isSysReadme = hasSystemReadmeTag(merged) || hasSystemReadmeFrontmatter(row.content !== null ? String(row.content) : null);
    this.db
      .prepare("UPDATE engrams SET tags_json = ?, is_system_readme = ? WHERE engram_id = ?")
      .run(JSON.stringify(merged), isSysReadme ? 1 : 0, engramId);
    if (isSysReadme) {
      this.db.prepare("DELETE FROM engram_vectors WHERE engram_id = ?").run(engramId);
      this.db.prepare("DELETE FROM embeddings WHERE engram_id = ?").run(engramId);
      this.db.prepare("DELETE FROM sync_meta WHERE engram_id = ?").run(engramId);
    }
    if (!row.private && !row.redacted && row.content !== null) {
      const tagStr = merged.join(" ");
      this.db.prepare("DELETE FROM engrams_fts WHERE engram_id = ?").run(engramId);
      this.db.prepare("INSERT INTO engrams_fts (engram_id, title, content, tags) VALUES (?, ?, ?, ?)").run(
        engramId,
        String(row.title),
        String(row.content),
        tagStr,
      );
      const prov = this.getProvenance(engramId);
      if (row.author_role === "self") {
        this.db.prepare("DELETE FROM fts_human WHERE engram_id = ?").run(engramId);
        if (prov?.human_delta && prov.human_delta.trim().length > 0) {
          this.db.prepare("INSERT INTO fts_human (engram_id, title, content, tags) VALUES (?, ?, ?, ?)").run(
            engramId,
            String(row.title),
            prov.human_delta,
            tagStr,
          );
        } else if (prov?.origin === "origin:ai-drafted-pasted" || prov?.origin === "origin:external-pasted") {
          // Keep pasted AI/external text out of fts_human
        } else {
          this.db.prepare("INSERT INTO fts_human (engram_id, title, content, tags) VALUES (?, ?, ?, ?)").run(
            engramId,
            String(row.title),
            String(row.content),
            tagStr,
          );
        }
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
    this.invalidateCaches();
    return merged;
  }

  upsertSynapse(sourceId: string, targetId: string, relation: SynapseRelation, weight: number): void {
    this.stmtInsSynapse.run(sourceId, targetId, relation, weight);
    this.invalidateCaches();
  }

  deleteSynapse(sourceId: string, targetId: string, relation: SynapseRelation): void {
    this.db
      .prepare("DELETE FROM synapses WHERE source_id = ? AND target_id = ? AND relation = ?")
      .run(sourceId, targetId, relation);
    this.invalidateCaches();
  }

  /**
   * Prunes weak `inferred` synapses strictly below `minWeight`.
   * Authored and provenance synapses are strictly preserved.
   */
  pruneWeakInferredSynapses(minWeight = 0.35, scopedNodeIds?: readonly string[]): number {
    if (scopedNodeIds && scopedNodeIds.length === 0) return 0;
    let info: { changes: number | bigint };
    if (scopedNodeIds && scopedNodeIds.length > 0) {
      const placeholders = scopedNodeIds.map(() => "?").join(", ");
      info = this.db
        .prepare(`
          DELETE FROM synapses
          WHERE relation = 'inferred'
            AND weight < ?
            AND (source_id IN (${placeholders}) OR target_id IN (${placeholders}))
        `)
        .run(minWeight, ...scopedNodeIds, ...scopedNodeIds);
    } else {
      info = this.db
        .prepare("DELETE FROM synapses WHERE relation = 'inferred' AND weight < ?")
        .run(minWeight);
    }
    const changes = Number(info.changes ?? 0);
    if (changes > 0) this.invalidateCaches();
    return changes;
  }

  recordLearningFeedback(entry: {
    engram_id?: string | null;
    action: "pin" | "dismiss";
    scope?: string;
    reason?: string | null;
    ts?: string;
  }): LearningFeedbackRow {
    entry = withoutSecrets(entry);
    const scope = entry.scope ?? "tagger";
    const ts = entry.ts ?? new Date().toISOString();
    const res = this.db
      .prepare("INSERT INTO learning_feedback (engram_id, action, scope, reason, ts) VALUES (?, ?, ?, ?, ?)")
      .run(entry.engram_id ?? null, entry.action, scope, entry.reason ?? null, ts);
    return {
      id: Number(res.lastInsertRowid ?? 0),
      engram_id: entry.engram_id ?? null,
      action: entry.action,
      scope,
      reason: entry.reason ?? null,
      ts,
    };
  }

  listLearningFeedback(scope = "tagger", limit = 500): LearningFeedbackRow[] {
    const cap = Math.max(1, Math.min(limit, 5000));
    const rows = this.db
      .prepare("SELECT id, engram_id, action, scope, reason, ts FROM learning_feedback WHERE scope = ? ORDER BY ts DESC, id DESC LIMIT ?")
      .all(scope, cap) as Array<Record<string, unknown>>;
    return rows.reverse().map((r) => ({
      id: Number(r.id),
      engram_id: r.engram_id ? String(r.engram_id) : null,
      action: (r.action === "pin" ? "pin" : "dismiss"),
      scope: String(r.scope),
      reason: r.reason ? String(r.reason) : null,
      ts: String(r.ts),
    }));
  }

  /** Fast O(1) lookup for citation verification and guardrail role checks (includes private/redacted/tags/provenance flags). */
  getCitationMeta(
    engramId: string,
  ): (Pick<Engram, "engram_id" | "author_role" | "private" | "redacted"> & { origin?: string | null; pasted_mixed_override?: boolean; tags?: string[] }) | null {
    const row = this.stmtGetCitationMeta.get(engramId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      engram_id: String(row.engram_id),
      author_role: row.author_role as AuthorRole,
      private: Boolean(row.private),
      redacted: Boolean(row.redacted),
      tags: JSON.parse(String(row.tags_json ?? "[]")) as string[],
      origin: row.origin ? String(row.origin) : null,
      pasted_mixed_override: Boolean(row.pasted_mixed_override),
    };
  }

  // --- Provenance & Shingles ---
  clearProvenanceTables(): void {
    this.db.exec("DELETE FROM shingle_keys; DELETE FROM engram_provenance; DELETE FROM fts_human_delta;");
    this.invalidateCaches();
  }

  insertEngramShingles(engramId: string, authorRole: AuthorRole, createdAt: string, shingles: readonly ShingleRow[]): void {
    if (shingles.length === 0) return;
    // A shingle that enough records of this author already hold is common text: it is not kept again.
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO shingle_keys (shingle_hash, engram_id, author_role, created_at, n)
      SELECT ?1, ?2, ?3, ?4, ?5
      WHERE (SELECT COUNT(*) FROM shingle_keys WHERE shingle_hash = ?1 AND author_role = ?3) < ${HOLDERS_PER_SHINGLE}
    `);
    this.withTransaction(() => {
      // In hash order, so that the rows of one record land together in the index.
      for (const s of [...shingles].sort((a, b) => (a.shingle_hash < b.shingle_hash ? -1 : 1))) {
        stmt.run(s.shingle_hash, engramId, authorRole, createdAt, s.n);
      }
    });
  }

  /** The records worth comparing a new one with, found in one query: see `closest`. */
  findPriorEngramIdsByShingles(hashes: readonly string[], createdAt: string, excludeId: string): string[] {
    if (hashes.length === 0) return [];
    // Filter strictly by epoch ms inside classifyProvenance() so timezone offsets (+08:00 vs Z) are never dropped.
    // An owner's record that was itself copied is no origin, so it takes no candidate's place.
    const rows = this.db
      .prepare(`
        SELECT s.engram_id, s.author_role, MIN(s.created_at) AS created_at, COUNT(*) AS shared
        FROM json_each(?) j CROSS JOIN shingle_keys s ON s.shingle_hash = j.value
        LEFT JOIN engram_provenance p ON p.engram_id = s.engram_id
        WHERE s.engram_id != ? AND (s.author_role = 'ai' OR p.origin IS NULL OR p.origin IN ('origin:own', 'origin:own-reused'))
        GROUP BY s.engram_id
      `)
      .all(JSON.stringify(hashes), excludeId) as Array<{ engram_id: string; author_role: string; created_at: string; shared: number }>;
    return closest(rows, createdAt);
  }

  loadPriorCandidateMeta(engramIds: readonly string[]): PriorCandidateMeta[] {
    if (engramIds.length === 0) return [];
    const out: PriorCandidateMeta[] = [];
    const chunkSize = 200;
    for (let i = 0; i < engramIds.length; i += chunkSize) {
      const slice = engramIds.slice(i, i + chunkSize);
      const placeholders = slice.map(() => "?").join(", ");
      const rows = this.db
        .prepare(`
          SELECT
            e.engram_id, e.author_role, e.created_at, COALESCE(e.content, '') AS content,
            p.origin, p.canonical_origin_id
          FROM engrams e
          LEFT JOIN engram_provenance p ON p.engram_id = e.engram_id
          WHERE e.engram_id IN (${placeholders}) AND e.private = 0 AND e.redacted = 0
        `)
        .all(...slice) as Array<Record<string, unknown>>;
      for (const r of rows) {
        out.push({
          engram_id: String(r.engram_id),
          author_role: r.author_role as AuthorRole,
          created_at: String(r.created_at),
          content: String(r.content ?? ""),
          origin: r.origin ? (String(r.origin) as PriorCandidateMeta["origin"]) : null,
          canonical_origin_id: r.canonical_origin_id ? String(r.canonical_origin_id) : null,
          shingle_count_5: 0,
          shingle_count_7: 0,
        });
      }
    }
    return out;
  }

  private insertHuman(id: string, title: string, content: string, tags: string): void {
    this.lastHuman = { id, row: this.stmtInsFtsHuman.run(id, title, content, tags).lastInsertRowid };
  }

  private deleteHuman(id: string): void {
    const last = this.lastHuman;
    if (last?.id === id && this.db.prepare("DELETE FROM fts_human WHERE rowid = ? AND engram_id = ?").run(last.row, id).changes) return;
    this.stmtDelFtsHuman.run(id);
  }

  upsertProvenance(record: ProvenanceRecord): void {
    // The pasted part is text of its own, saved and searched: no key goes into it.
    record = withoutSecrets(record);
    // A record classified for the first time has no row of pasted text to look for.
    const seenBefore = this.db.prepare("SELECT 1 FROM engram_provenance WHERE engram_id = ?").get(record.engram_id);
    this.db
      .prepare(`
        INSERT OR REPLACE INTO engram_provenance (
          engram_id, origin, prompt_lineage_id, canonical_origin_id,
          human_delta, pasted_mixed_override, boost_multiplier, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        record.engram_id,
        record.origin,
        record.prompt_lineage_id,
        record.canonical_origin_id,
        record.human_delta,
        record.pasted_mixed_override ? 1 : 0,
        record.boost_multiplier,
        record.updated_at,
      );

    // Sync human_delta into fts_human_delta and keep fts_human epistemically pure
    if (seenBefore) this.db.prepare("DELETE FROM fts_human_delta WHERE engram_id = ?").run(record.engram_id);
    const meta = this.db
      .prepare("SELECT title, content, tags_json, author_role, private, redacted FROM engrams WHERE engram_id = ?")
      .get(record.engram_id) as Record<string, unknown> | undefined;

    if (meta && !meta.private && !meta.redacted) {
      const tags = JSON.parse(String(meta.tags_json ?? "[]")) as string[];
      const tagStr = [...new Set([...tags, record.origin])].join(" ");
      if (record.human_delta && record.human_delta.trim().length > 0) {
        this.db.prepare("INSERT INTO fts_human_delta (engram_id, human_delta) VALUES (?, ?)").run(
          record.engram_id,
          record.human_delta,
        );
        if (meta.author_role === "self") {
          this.deleteHuman(record.engram_id);
          this.insertHuman(record.engram_id, String(meta.title), record.human_delta, tagStr);
        }
      } else if (record.origin === "origin:ai-drafted-pasted" || record.origin === "origin:external-pasted") {
        this.deleteHuman(record.engram_id);
      } else if (meta.author_role === "self" && meta.content !== null) {
        this.deleteHuman(record.engram_id);
        this.insertHuman(record.engram_id, String(meta.title), String(meta.content), tagStr);
      }
    }
    this.invalidateCaches();
  }

  getProvenance(engramId: string): ProvenanceRecord | null {
    const r = this.db
      .prepare("SELECT * FROM engram_provenance WHERE engram_id = ?")
      .get(engramId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      engram_id: String(r.engram_id),
      origin: String(r.origin) as ProvenanceRecord["origin"],
      prompt_lineage_id: r.prompt_lineage_id ? String(r.prompt_lineage_id) : null,
      canonical_origin_id: r.canonical_origin_id ? String(r.canonical_origin_id) : null,
      human_delta: r.human_delta ? String(r.human_delta) : null,
      pasted_mixed_override: Boolean(r.pasted_mixed_override),
      boost_multiplier: Number(r.boost_multiplier ?? 1.0),
      updated_at: String(r.updated_at),
    };
  }

  listAllPublicEngramsChronological(): Array<{
    engram_id: string;
    author_role: AuthorRole;
    created_at: string;
    content: string | null;
    tags: string[];
  }> {
    const rows = this.db
      .prepare(`
        SELECT engram_id, author_role, created_at, content, tags_json
        FROM engrams
        WHERE private = 0 AND redacted = 0 AND is_system_readme = 0
        ORDER BY created_at ASC, engram_id ASC
      `)
      .all() as Array<Record<string, unknown>>;
    return rows
      .map((r) => ({
        engram_id: String(r.engram_id),
        author_role: r.author_role as AuthorRole,
        created_at: String(r.created_at),
        content: r.content !== null ? String(r.content) : null,
        tags: JSON.parse(String(r.tags_json ?? "[]")) as string[],
      }))
      .sort((a, b) => {
        const ta = Date.parse(a.created_at);
        const tb = Date.parse(b.created_at);
        if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) return ta - tb;
        return a.engram_id.localeCompare(b.engram_id);
      });
  }

  listSyntheticCandidateEngrams(): Array<{
    engram_id: string;
    private: boolean;
    redacted: boolean;
    tags: string[];
  }> {
    // Strictly match proven synthetic smoke-test markers; never touch legitimate memory_save or human notes mentioning test words.
    const rows = this.db
      .prepare(`
        SELECT engram_id, private, redacted, tags_json
        FROM engrams
        WHERE (lower(COALESCE(source_app, '')) = 'astral-router' AND source_conversation_id LIKE 'router\\_%' ESCAPE '\\')
           OR (lower(COALESCE(source_app, '')) = 'astral-router' AND lower(COALESCE(content, '')) LIKE '%zorbflux gaskets%')
           OR lower(tags_json) LIKE '%"synthetic:test"%'
        ORDER BY created_at ASC, engram_id ASC
      `)
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      engram_id: String(r.engram_id),
      private: Boolean(r.private),
      redacted: Boolean(r.redacted),
      tags: JSON.parse(String(r.tags_json ?? "[]")) as string[],
    }));
  }

  /** Returns non-private, non-redacted personal Engrams with zero synapses (orphans). */
  listOrphanEngrams(limit = 50): Array<{ engram_id: string; title: string; author_role: AuthorRole; created_at: string; project_slug: string | null }> {
    const rows = this.db
      .prepare(`
        SELECT e.engram_id, e.title, e.author_role, e.created_at, e.project_slug
        FROM engrams e
        LEFT JOIN engram_provenance p ON p.engram_id = e.engram_id
        WHERE e.private = 0
          AND e.redacted = 0
          AND e.shelf = 'kept'
          AND e.is_system_readme = 0
          AND ${EXCLUDE_SYS_README_TAGS_SQL("e")}
          AND ${PERSONAL_EXCLUDE_TAGS_SQL("e")}
          AND (p.engram_id IS NULL OR (p.pasted_mixed_override = 0 AND p.origin NOT IN ('origin:ai-drafted-pasted', 'origin:external-pasted')))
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
    const rows = (projectSlug
      ? this.stmtListRecentSavedProj.all(projectSlug, cap)
      : this.stmtListRecentSavedAll.all(cap)) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      engram_id: String(r.engram_id),
      project_slug: r.project_slug ? String(r.project_slug) : null,
      author_role: r.author_role as AuthorRole,
      created_at: String(r.created_at),
      snippet: String(r.snippet).replace(/\s+/g, " ").trim(),
    }));
  }

  /** Returns recent genuine human `self` Engrams (strictly excluding AI-ops, pasted AI, and synthetic test rows). */
  listRecentSelfEngrams(limit = 20): Array<{ engram_id: string; title: string; created_at: string; project_slug: string | null; tags: string[] }> {
    const rows = this.db
      .prepare(`
        SELECT e.engram_id, e.title, e.created_at, e.project_slug, e.tags_json
        FROM engrams e
        LEFT JOIN engram_provenance p ON p.engram_id = e.engram_id
        WHERE e.author_role = 'self'
          AND e.private = 0
          AND e.redacted = 0
          AND e.is_system_readme = 0
          AND ${EXCLUDE_SYS_README_TAGS_SQL("e")}
          AND ${PERSONAL_EXCLUDE_TAGS_SQL("e")}
          AND (
            (p.engram_id IS NULL AND e.pasted_mixed = 0)
            OR (p.origin = 'origin:own' AND p.pasted_mixed_override = 0)
            OR (p.origin = 'origin:own-reused' AND p.pasted_mixed_override = 0 AND e.pasted_mixed = 0)
          )
        ORDER BY e.created_at DESC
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

  /** Returns recent non-private, non-redacted AI-ops Engrams (ai-session, tool, subagent, system-event, astral-router, synthetic:test). */
  listRecentAiOpsEngrams(
    limit = 20,
  ): Array<{ engram_id: string; title: string; author_role: AuthorRole; created_at: string; project_slug: string | null; tags: string[] }> {
    const rows = this.db
      .prepare(`
        SELECT e.engram_id, e.title, e.author_role, e.created_at, e.project_slug, e.tags_json
        FROM engrams e
        WHERE e.private = 0
          AND e.redacted = 0
          AND ${AI_OPS_MATCH_SQL("e")}
        ORDER BY e.created_at DESC
        LIMIT ?
      `)
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      engram_id: String(r.engram_id),
      title: String(r.title),
      author_role: r.author_role as AuthorRole,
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
    const cacheKey = JSON.stringify(q);
    const cached = this.searchCache.get(cacheKey);
    if (cached && cached.version === this.writeVersion) {
      // Refresh LRU recency
      this.searchCache.delete(cacheKey);
      this.searchCache.set(cacheKey, cached);
      return cached.hits.map((h) => ({ ...h }));
    }

    const rawLimit = q.limit;
    const limit = rawLimit !== undefined && Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(Math.trunc(rawLimit), 500)
      : 20;
    const safeQuery = q.query
      .replace(/["*^():]/g, " ")
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((t) => `"${t}"`)
      .join(" OR ");
    if (!safeQuery) return [];

    const scope: SearchScope = q.scope ?? "all";
    const conditions = ["e.private = 0", "e.redacted = 0"];
    const params: Array<string | number> = [safeQuery, safeQuery];

    if (scope === "personal") {
      conditions.push("e.shelf = 'kept'");
      conditions.push("e.author_role = 'self'");
      conditions.push("e.is_system_readme = 0");
      conditions.push(EXCLUDE_SYS_README_TAGS_SQL("e"));
      conditions.push(PERSONAL_SCOPE_EXCLUDE_SQL("e"));
      conditions.push("(p.engram_id IS NULL OR p.origin IN ('origin:own', 'origin:own-reused') OR (p.human_delta IS NOT NULL AND trim(p.human_delta) != ''))");
      conditions.push("(p.engram_id IS NOT NULL OR (lower(e.tags_json) NOT LIKE '%\"origin:ai-drafted-pasted\"%' AND lower(e.tags_json) NOT LIKE '%\"origin:external-pasted\"%'))");
      // P1-3: For hybrid/external-pasted rows, require the match to come from fts_human_delta (never the pasted AI/external body).
      conditions.push("(p.origin IS NULL OR p.origin NOT IN ('origin:external-pasted', 'origin:human-edited-ai') OR bm.from_delta = 1)");
    } else if (scope === "ai-ops") {
      conditions.push(AI_OPS_MATCH_SQL("e"));
    }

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
    if (scope !== "ai-ops" && !q.include_tools && q.author_role !== "other") {
      conditions.push("e.tags_json NOT LIKE '%\"layer:tool\"%'");
    } else if (scope === "ai-ops" && q.include_tools === false) {
      conditions.push("e.tags_json NOT LIKE '%\"layer:tool\"%'");
    }
    if (q.include_subagents === false) {
      conditions.push("e.tags_json NOT LIKE '%\"layer:subagent\"%'");
    }
    const includeSys = q.include_system_readmes === true;
    if (!includeSys && scope !== "ai-ops") {
      conditions.push("e.is_system_readme = 0");
      conditions.push(EXCLUDE_SYS_README_TAGS_SQL("e"));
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
    const fetchLimit = Math.min(Math.max(limit * 3, limit + 20), 300);
    params.push(fetchLimit);

    // Provenance-aware BM25 ranking:
    // - origin:own retains 1.3x boost even when word_count > 500
    // - origin:ai-drafted-pasted / origin:external-pasted drop to 0.9x
    // - origin:own-reused / origin:human-edited-ai use 1.0x
    // - Also matches extracted human_delta via fts_human_delta.
    const sql = `
      WITH matched AS (
        SELECT engram_id, (-bm25(engrams_fts, 0.0, 5.0, 1.0, 2.0)) AS rel, 0 AS from_delta
        FROM engrams_fts
        WHERE engrams_fts MATCH ?
        UNION ALL
        SELECT engram_id, (-bm25(fts_human_delta, 0.0, 2.5)) AS rel, 1 AS from_delta
        FROM fts_human_delta
        WHERE fts_human_delta MATCH ?
      ),
      best_match AS (
        SELECT engram_id, MAX(rel) AS rel, MAX(from_delta) AS from_delta
        FROM matched
        GROUP BY engram_id
      )
      SELECT
        e.engram_id,
        e.title,
        e.display_title,
        e.space_name,
        e.subproject,
        COALESCE(substr(e.content, 1, ${snippetLen}), '') AS snippet,
        e.author_role,
        e.shelf,
        e.source_platform,
        e.source_app,
        e.created_at,
        e.project_slug,
        e.pasted_mixed,
        p.origin,
        p.prompt_lineage_id,
        p.canonical_origin_id,
        p.human_delta,
        (bm.rel + 1.0) *
          CASE
            WHEN p.origin = 'origin:own' THEN COALESCE(p.boost_multiplier, 1.3)
            WHEN p.origin IS NOT NULL THEN COALESCE(p.boost_multiplier, 1.0)
            WHEN e.author_role = 'self' AND e.pasted_mixed = 0 THEN 1.3
            ELSE 1.0
          END *
          CASE WHEN e.shelf = 'kept' THEN 1.15 ELSE 1.0 END AS score
      FROM best_match bm
      JOIN engrams e ON e.engram_id = bm.engram_id
      LEFT JOIN engram_provenance p ON p.engram_id = e.engram_id
      WHERE ${conditions.join(" AND ")}
      ORDER BY score DESC, e.created_at DESC
      LIMIT ?
    `;

    const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    const rawHits = rows.map((r) => ({
      engram_id: String(r.engram_id),
      title: String(r.title),
      display_title: r.display_title ? String(r.display_title) : String(r.title),
      space_name: r.space_name ? String(r.space_name) : "Unsorted",
      subproject: r.subproject ? String(r.subproject) : null,
      snippet: String(r.snippet),
      author_role: r.author_role as AuthorRole,
      shelf: (r.shelf as Shelf) ?? "kept",
      source_platform: String(r.source_platform),
      source_app: r.source_app ? String(r.source_app) : null,
      created_at: String(r.created_at),
      project_slug: r.project_slug ? String(r.project_slug) : null,
      pasted_mixed: Boolean(r.pasted_mixed),
      score: Number(r.score),
      origin: r.origin ? String(r.origin) : null,
      prompt_lineage_id: r.prompt_lineage_id ? String(r.prompt_lineage_id) : null,
      canonical_origin_id: r.canonical_origin_id ? String(r.canonical_origin_id) : null,
      human_delta: r.human_delta ? String(r.human_delta) : null,
    }));

    // Collapse duplicate prompt_lineage_id hits into 1 canonical hit + reused_count
    const lineageGroups = new Map<string, typeof rawHits>();
    const standalone: typeof rawHits = [];
    for (const h of rawHits) {
      if (h.prompt_lineage_id) {
        let arr = lineageGroups.get(h.prompt_lineage_id);
        if (!arr) {
          arr = [];
          lineageGroups.set(h.prompt_lineage_id, arr);
        }
        arr.push(h);
      } else {
        standalone.push(h);
      }
    }

    const collapsed: SearchHit[] = [];
    for (const [lineageId, group] of lineageGroups) {
      // P2-3: Prefer origin:human-edited-ai over origin:ai-drafted-pasted so human_delta isn't hidden,
      // and always prefer canonical original for origin:own lineages.
      const canonical =
        group.find((g) => g.origin === "origin:own" && g.engram_id === g.canonical_origin_id) ??
        group.find((g) => g.origin === "origin:human-edited-ai") ??
        group.find((g) => g.engram_id === g.canonical_origin_id) ??
        group.slice().sort((a, b) => b.score - a.score || (a.created_at < b.created_at ? -1 : 1))[0]!;
      const countRow = this.db
        .prepare(`
          SELECT COUNT(*) AS c
          FROM engram_provenance p
          JOIN engrams e ON e.engram_id = p.engram_id
          WHERE p.prompt_lineage_id = ? AND e.private = 0 AND e.redacted = 0 AND e.is_system_readme = 0
        `)
        .get(lineageId) as { c?: number } | undefined;
      const totalInDb = Math.max(group.length, Number(countRow?.c ?? group.length));
      const { canonical_origin_id: _c, ...rest } = canonical;
      collapsed.push({
        ...rest,
        reused_count: Math.max(0, totalInDb - 1),
      });
    }
    for (const s of standalone) {
      const { canonical_origin_id: _c, ...rest } = s;
      collapsed.push({ ...rest, reused_count: 0 });
    }

    const hits = collapsed
      .sort((a, b) => b.score - a.score || (b.created_at < a.created_at ? -1 : 1))
      .slice(0, limit);

    if (this.searchCache.size >= SEARCH_CACHE_MAX) {
      const oldest = this.searchCache.keys().next().value;
      if (oldest !== undefined) this.searchCache.delete(oldest);
    }
    this.searchCache.set(cacheKey, { version: this.writeVersion, hits });
    return hits.map((h) => ({ ...h }));
  }

  async hybridSearch(q: SearchQuery): Promise<SearchHit[]> {
    const ftsHits = this.search(q);
    if (this.embeddingProvider.backend === "none") return ftsHits;
    const qVec = await this.embeddingProvider.embed(q.query);
    if (!qVec) return ftsHits;

    const sysFilter = q.include_system_readmes === true ? "" : `AND e.is_system_readme = 0 AND ${EXCLUDE_SYS_README_TAGS_SQL("e")}`;
    const embRows = this.db
      .prepare(`
        SELECT emb.engram_id, emb.vector_blob, e.author_role, e.pasted_mixed
        FROM embeddings emb
        JOIN engrams e ON e.engram_id = emb.engram_id
        WHERE e.private = 0 AND e.redacted = 0 ${sysFilter}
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

  /**
   * Stores a quantized int8 vector partitioned strictly by (engram_id, model_id).
   * Refuses/skips private, redacted, missing, invalid-scale, or `layer:tool` (case-insensitive) engrams.
   */
  upsertEngramVector(
    engramId: string,
    modelId: string,
    vec: Float32Array | { quant: Int8Array; scale: number; dims?: number },
    tags?: string[],
  ): boolean {
    if (tags && tags.some((t) => t.toLowerCase() === "layer:tool")) {
      return false;
    }
    if (hasSystemReadmeTag(tags)) {
      return false;
    }
    const meta = this.db
      .prepare("SELECT private, redacted, is_system_readme, tags_json, content FROM engrams WHERE engram_id = ?")
      .get(engramId) as { private?: number; redacted?: number; is_system_readme?: number; tags_json?: string; content?: string | null } | undefined;
    if (!meta || Number(meta.private) === 1 || Number(meta.redacted) === 1 || Number(meta.is_system_readme) === 1) {
      return false;
    }
    if (typeof meta.tags_json === "string" && (meta.tags_json.toLowerCase().includes('"layer:tool"') || hasSystemReadmeTag(meta.tags_json))) {
      return false;
    }
    if (hasSystemReadmeFrontmatter(meta.content)) {
      return false;
    }

    const { quant, scale } = vec instanceof Float32Array ? quantizeInt8(vec) : { quant: vec.quant, scale: vec.scale };
    const dims = vec instanceof Float32Array ? vec.length : (vec.dims ?? vec.quant.length);
    if (dims === 0 || quant.length !== dims || !Number.isFinite(scale) || scale < 0) {
      return false;
    }
    const blob = Buffer.from(quant.buffer, quant.byteOffset, quant.byteLength);
    this.db
      .prepare(`
        INSERT OR REPLACE INTO engram_vectors (engram_id, model_id, dims, quant_int8, scale, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(engramId, modelId, dims, blob, scale, new Date().toISOString());
    this.invalidateCaches();
    return true;
  }

  /** Reads quantized vectors strictly for a single model_id, excluding private, redacted, layer:tool, and system_readme rows. */
  getEngramVectors(modelId: string, dims?: number): EngramVectorRow[] {
    const rows = (dims !== undefined
      ? this.db
          .prepare(`
            SELECT v.engram_id, v.model_id, v.dims, v.quant_int8, v.scale, v.updated_at
            FROM engram_vectors v
            INNER JOIN engrams e ON e.engram_id = v.engram_id
            WHERE v.model_id = ? AND v.dims = ?
              AND e.private = 0 AND e.redacted = 0 AND e.is_system_readme = 0
              AND lower(e.tags_json) NOT LIKE '%"layer:tool"%'
              AND ${EXCLUDE_SYS_README_TAGS_SQL("e")}
          `)
          .all(modelId, dims)
      : this.db
          .prepare(`
            SELECT v.engram_id, v.model_id, v.dims, v.quant_int8, v.scale, v.updated_at
            FROM engram_vectors v
            INNER JOIN engrams e ON e.engram_id = v.engram_id
            WHERE v.model_id = ?
              AND e.private = 0 AND e.redacted = 0 AND e.is_system_readme = 0
              AND lower(e.tags_json) NOT LIKE '%"layer:tool"%'
              AND ${EXCLUDE_SYS_README_TAGS_SQL("e")}
          `)
          .all(modelId)) as Array<Record<string, unknown>>;

    return rows.map((r) => {
      const raw = r.quant_int8 as Uint8Array;
      const quant = new Int8Array(raw.byteLength);
      quant.set(new Int8Array(raw.buffer, raw.byteOffset, raw.byteLength));
      return {
        engram_id: String(r.engram_id),
        model_id: String(r.model_id),
        dims: Number(r.dims),
        quant,
        scale: Number(r.scale),
        updated_at: String(r.updated_at),
      };
    });
  }

  countEngramVectors(modelId?: string): number {
    const row = (modelId
      ? this.db.prepare("SELECT COUNT(*) AS cnt FROM engram_vectors WHERE model_id = ?").get(modelId)
      : this.db.prepare("SELECT COUNT(*) AS cnt FROM engram_vectors").get()) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  /** Lists non-private, non-redacted, non-`layer:tool` engrams lacking a vector for `modelId`. */
  listUnembeddedEngrams(
    modelId: string,
    limit = 50,
    skipTags?: string[],
  ): Array<{ engram_id: string; title: string; content: string; tags: string[] }> {
    const cap = Number.isFinite(limit) ? Math.max(1, Math.min(Math.trunc(limit), 500)) : 50;
    const blocked = new Set(["layer:tool", "system:readme", "index:false", ...(skipTags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean)]);
    const conds = [
      "e.private = 0",
      "e.redacted = 0",
      "e.is_system_readme = 0",
      "e.content IS NOT NULL",
      "NOT EXISTS (SELECT 1 FROM engram_vectors v WHERE v.engram_id = e.engram_id AND v.model_id = ?)",
    ];
    const params: Array<string | number> = [modelId];
    for (const tag of blocked) {
      conds.push("lower(e.tags_json) NOT LIKE ?");
      params.push(`%"${tag.replace(/[%_"]/g, "")}"%`);
    }
    params.push(Math.min(cap * 2 + 50, 1000));
    const rows = this.db
      .prepare(`
        SELECT e.engram_id, e.title, e.content, e.tags_json
        FROM engrams e
        WHERE ${conds.join(" AND ")}
        ORDER BY e.created_at DESC
        LIMIT ?
      `)
      .all(...params) as Array<Record<string, unknown>>;

    return rows
      .filter((r) => !hasSystemReadmeFrontmatter(String(r.content ?? "")))
      .slice(0, cap)
      .map((r) => ({
        engram_id: String(r.engram_id),
        title: String(r.title),
        content: String(r.content ?? ""),
        tags: JSON.parse(String(r.tags_json ?? "[]")) as string[],
      }));
  }

  /** Lists non-private, non-redacted, non-`layer:tool` engrams eligible for Option A normalization/tagging. */
  listPublicEngramsForTagging(
    limit = 50,
    opts?: { authorRole?: AuthorRole; skipExisting?: boolean },
  ): Array<{
    engram_id: string;
    title: string;
    content: string;
    author_role: AuthorRole;
    shelf: Shelf;
    tags: string[];
    project_slug: string | null;
  }> {
    const cap = Number.isFinite(limit) ? Math.max(1, Math.min(Math.trunc(limit), 500)) : 50;
    const conds = [
      "e.private = 0",
      "e.redacted = 0",
      "e.is_system_readme = 0",
      "e.content IS NOT NULL",
      "lower(e.tags_json) NOT LIKE '%\"layer:tool\"%'",
      EXCLUDE_SYS_README_TAGS_SQL("e"),
    ];
    const params: Array<string | number> = [];
    if (opts?.authorRole) {
      conds.push("e.author_role = ?");
      params.push(opts.authorRole);
    }
    if (opts?.skipExisting !== false) {
      conds.push("NOT EXISTS (SELECT 1 FROM sync_meta m WHERE m.engram_id = e.engram_id)");
    }
    params.push(Math.min(cap * 2 + 50, 1000));
    const rows = this.db
      .prepare(`
        SELECT e.engram_id, e.title, e.content, e.author_role, e.shelf, e.tags_json, e.project_slug
        FROM engrams e
        WHERE ${conds.join(" AND ")}
        ORDER BY e.created_at DESC
        LIMIT ?
      `)
      .all(...params) as Array<Record<string, unknown>>;

    return rows
      .filter((r) => !hasSystemReadmeFrontmatter(String(r.content ?? "")))
      .slice(0, cap)
      .map((r) => ({
        engram_id: String(r.engram_id),
        title: String(r.title),
        content: String(r.content ?? ""),
        author_role: r.author_role as AuthorRole,
        shelf: (r.shelf as Shelf) ?? "kept",
        tags: JSON.parse(String(r.tags_json ?? "[]")) as string[],
        project_slug: r.project_slug ? String(r.project_slug) : null,
      }));
  }

  upsertSyncMeta(record: SyncMetaRow): void {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO sync_meta (
          engram_id, intent, domain, project_slug, tags_json, language_bucket,
          top1, margin, abstained, inferred_synapses_json, provenance, model_id, ts
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        record.engram_id,
        record.intent,
        record.domain,
        record.project_slug,
        JSON.stringify(record.tags),
        record.language_bucket,
        record.top1,
        record.margin,
        record.abstained ? 1 : 0,
        JSON.stringify(record.inferred_synapses),
        record.provenance,
        record.model_id,
        record.ts,
      );
    this.invalidateCaches();
  }

  getSyncMeta(engramId: string): SyncMetaRow | null {
    const r = this.db.prepare("SELECT * FROM sync_meta WHERE engram_id = ?").get(engramId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return this.mapSyncMetaRow(r);
  }

  listSyncMeta(limit = 100): SyncMetaRow[] {
    const rows = this.db
      .prepare("SELECT * FROM sync_meta ORDER BY ts DESC LIMIT ?")
      .all(Math.max(1, Math.min(limit, 5000))) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSyncMetaRow(r));
  }

  private mapSyncMetaRow(r: Record<string, unknown>): SyncMetaRow {
    return {
      engram_id: String(r.engram_id),
      intent: String(r.intent),
      domain: r.domain ? String(r.domain) : null,
      project_slug: r.project_slug ? String(r.project_slug) : null,
      tags: JSON.parse(String(r.tags_json ?? "[]")) as string[],
      language_bucket: (r.language_bucket === "tl-mixed" ? "tl-mixed" : "en"),
      top1: Number(r.top1 ?? 0),
      margin: Number(r.margin ?? 0),
      abstained: Boolean(r.abstained),
      inferred_synapses: JSON.parse(String(r.inferred_synapses_json ?? "[]")) as Array<{ target_id: string; weight: number }>,
      provenance: (r.provenance as SyncMetaRow["provenance"]) ?? "auto-rules",
      model_id: String(r.model_id),
      ts: String(r.ts),
    };
  }

  /**
   * Two-stage hybrid search strictly isolated by (model_id, dims).
   * - Stage 1: FTS5 top-500 lexical candidates (excluding private/redacted).
   * - Stage 2: Rerank via int8 cosine + surface pure semantic/Taglish matches from engram_vectors
   *   WHERE model_id = ? AND dims = ? ONLY. Never compares across models or dimensions.
   * Seamlessly falls back to pure FTS5 when mode === "off", queryVector is absent, or no vectors exist.
   */
  hybridSearchInt8(query: string, opts: HybridSearchInt8Options = {}): SearchHit[] {
    const limit = opts.limit ?? 20;
    const ftsLimit = Math.max(limit, Math.min(opts.ftsCandidates ?? 500, 1000));
    const ftsHits = this.search({
      query,
      author_role: opts.authorRole,
      shelf: opts.shelf,
      project_slug: opts.projectSlug,
      source_app: opts.sourceApp,
      tag: opts.tag,
      include_tools: opts.includeTools,
      include_subagents: opts.includeSubagents,
      include_system_readmes: opts.includeSystemReadmes,
      from: opts.from,
      to: opts.to,
      limit: ftsLimit,
    });

    const mode = opts.mode ?? "auto";
    if (mode === "off" || !opts.queryVector || !opts.modelId || opts.queryVector.length === 0) {
      return ftsHits.slice(0, limit);
    }

    const qDims = opts.queryVector.length;
    const { quant: qQuant, scale: qScale } = quantizeInt8(opts.queryVector);
    if (qScale === 0) {
      return ftsHits.slice(0, limit);
    }

    const conds = ["e.private = 0", "e.redacted = 0", "v.model_id = ?", "v.dims = ?"];
    const params: Array<string | number> = [opts.modelId, qDims];
    if (opts.authorRole) {
      conds.push("e.author_role = ?");
      params.push(opts.authorRole);
    }
    if (opts.shelf && opts.shelf !== "all") {
      conds.push("e.shelf = ?");
      params.push(opts.shelf);
    }
    if (opts.projectSlug) {
      conds.push("e.project_slug = ?");
      params.push(opts.projectSlug);
    }
    if (opts.sourceApp) {
      conds.push("e.source_app = ?");
      params.push(opts.sourceApp);
    }
    if (opts.tag) {
      conds.push("e.tags_json LIKE ?");
      params.push(`%"${opts.tag.replace(/[%_"]/g, "")}"%`);
    }
    if (!opts.includeTools && opts.authorRole !== "other") {
      conds.push("lower(e.tags_json) NOT LIKE '%\"layer:tool\"%'");
    }
    if (opts.includeSubagents === false) {
      conds.push("lower(e.tags_json) NOT LIKE '%\"layer:subagent\"%'");
    }
    const includeSys = opts.includeSystemReadmes === true;
    if (!includeSys) {
      conds.push("e.is_system_readme = 0");
      conds.push(EXCLUDE_SYS_README_TAGS_SQL("e"));
    }
    if (opts.from) {
      conds.push("e.created_at >= ?");
      params.push(opts.from);
    }
    if (opts.to) {
      conds.push("e.created_at <= ?");
      params.push(opts.to);
    }

    const vecRows = this.db
      .prepare(`
        SELECT
          v.engram_id,
          v.quant_int8,
          v.scale,
          e.title,
          COALESCE(substr(e.content, 1, 160), '') AS snippet,
          e.author_role,
          e.shelf,
          e.source_platform,
          e.source_app,
          e.created_at,
          e.project_slug,
          e.pasted_mixed
        FROM engram_vectors v
        JOIN engrams e ON e.engram_id = v.engram_id
        WHERE ${conds.join(" AND ")}
      `)
      .all(...params) as Array<Record<string, unknown>>;

    if (vecRows.length === 0) {
      return ftsHits.slice(0, limit);
    }

    // Reciprocal Rank Fusion (RRF, k=60) so irrelevant low-cosine embedded docs never outrank
    // unembedded #1 exact FTS5 matches, while strong semantic/Taglish vector matches lift cleanly into top-5.
    const RRF_K = 60;
    const minCosine = opts.minVectorCosine ?? 0.25;

    const ftsRankMap = new Map<string, { rank: number; hit: SearchHit }>();
    for (let i = 0; i < ftsHits.length; i++) {
      ftsRankMap.set(ftsHits[i]!.engram_id, { rank: i + 1, hit: ftsHits[i]! });
    }

    const vecCandidates: Array<{
      id: string;
      sim: number;
      hit: SearchHit;
      boost: number;
    }> = [];

    for (const r of vecRows) {
      const id = String(r.engram_id);
      const raw = r.quant_int8 as Uint8Array;
      // Guard corrupt BLOBs whose byte length does not match query dims (never crash search).
      if (raw.byteLength !== qDims) continue;
      const quant = new Int8Array(raw.buffer, raw.byteOffset, raw.byteLength);
      const sim = cosineInt8(qQuant, qScale, quant, Number(r.scale));
      if (!Number.isFinite(sim) || sim < minCosine) continue;

      const authorRole = r.author_role as AuthorRole;
      const shelf = (r.shelf as Shelf) ?? "kept";
      const pastedMixed = Boolean(r.pasted_mixed);
      const boost = (authorRole === "self" && !pastedMixed ? 1.3 : 1.0) * (shelf === "kept" ? 1.15 : 1.0);
      const hit: SearchHit = ftsRankMap.get(id)?.hit ?? {
        engram_id: id,
        title: String(r.title),
        snippet: String(r.snippet),
        author_role: authorRole,
        shelf,
        source_platform: String(r.source_platform),
        source_app: r.source_app ? String(r.source_app) : null,
        created_at: String(r.created_at),
        project_slug: r.project_slug ? String(r.project_slug) : null,
        pasted_mixed: pastedMixed,
        score: 0,
      };
      vecCandidates.push({ id, sim, hit, boost });
    }

    vecCandidates.sort((a, b) => b.sim - a.sim);
    const vecRankMap = new Map<string, { rank: number; hit: SearchHit; sim: number; boost: number }>();
    for (let i = 0; i < vecCandidates.length; i++) {
      const c = vecCandidates[i]!;
      vecRankMap.set(c.id, { rank: i + 1, hit: c.hit, sim: c.sim, boost: c.boost });
    }

    const allIds = new Set<string>([...ftsRankMap.keys(), ...vecRankMap.keys()]);
    const fused: SearchHit[] = [];
    for (const id of allIds) {
      const fEntry = ftsRankMap.get(id);
      const vEntry = vecRankMap.get(id);
      const baseHit = fEntry?.hit ?? vEntry!.hit;
      const boost = (baseHit.author_role === "self" && !baseHit.pasted_mixed ? 1.3 : 1.0) * (baseHit.shelf === "kept" ? 1.15 : 1.0);
      const rrf = (fEntry ? 1.05 / (RRF_K + fEntry.rank) : 0) + (vEntry ? 1.0 / (RRF_K + vEntry.rank) : 0);
      fused.push({ ...baseHit, score: Number((rrf * boost).toFixed(6)) });
    }

    return fused
      .sort((a, b) => b.score - a.score || (b.created_at < a.created_at ? -1 : 1))
      .slice(0, limit);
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
    const row = this.stmtGetLatestSession.get(sessionId) as Record<string, unknown> | undefined;
    return row ? String(row.engram_id) : null;
  }

  /** Compact project summary for MCPFS cortex://projects resource. */
  listProjectsSummary(limit = 50): Array<{ project_slug: string; kept: number; saved: number; artifacts: number; latest: string }> {
    const rows = this.db
      .prepare(`
        SELECT
          COALESCE(project_slug, '(unscoped)') AS slug,
          SUM(CASE WHEN shelf = 'kept' THEN 1 ELSE 0 END) AS kept,
          SUM(CASE WHEN shelf = 'saved' THEN 1 ELSE 0 END) AS saved,
          SUM(CASE WHEN tags_json LIKE '%"layer:artifact"%' THEN 1 ELSE 0 END) AS artifacts,
          MAX(created_at) AS latest
        FROM engrams
        WHERE private = 0 AND redacted = 0
        GROUP BY slug
        ORDER BY latest DESC
        LIMIT ?
      `)
      .all(Math.min(200, Math.max(1, limit))) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      project_slug: String(r.slug),
      kept: Number(r.kept ?? 0),
      saved: Number(r.saved ?? 0),
      artifacts: Number(r.artifacts ?? 0),
      latest: String(r.latest ?? ""),
    }));
  }

  /** Compact list of indexed <1KB artifact pointers for a project (or all projects). */
  listArtifacts(projectSlug?: string | null, limit = 50): Array<{
    engram_id: string;
    project_slug: string | null;
    title: string;
    created_at: string;
    tags: string[];
    content: string;
  }> {
    const cap = Math.min(200, Math.max(1, limit));
    const rows = (projectSlug
      ? this.db
          .prepare(`
            SELECT engram_id, project_slug, title, created_at, tags_json, COALESCE(content, '') AS content
            FROM engrams
            WHERE private = 0 AND redacted = 0 AND shelf = 'saved' AND project_slug = ? AND tags_json LIKE '%"layer:artifact"%'
            ORDER BY created_at DESC
            LIMIT ?
          `)
          .all(projectSlug, cap)
      : this.db
          .prepare(`
            SELECT engram_id, project_slug, title, created_at, tags_json, COALESCE(content, '') AS content
            FROM engrams
            WHERE private = 0 AND redacted = 0 AND shelf = 'saved' AND tags_json LIKE '%"layer:artifact"%'
            ORDER BY created_at DESC
            LIMIT ?
          `)
          .all(cap)) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      engram_id: String(r.engram_id),
      project_slug: r.project_slug ? String(r.project_slug) : null,
      title: String(r.title),
      created_at: String(r.created_at),
      tags: JSON.parse(String(r.tags_json ?? "[]")) as string[],
      content: String(r.content ?? ""),
    }));
  }

  /** Updates an existing artifact pointer card in-place in the index without duplicating rows. */
  updateArtifactPointerIndex(engramId: string, title: string, content: string, tags: string[], projectSlug: string | null): void {
    const isSysReadme = hasSystemReadmeTag(tags) || hasSystemReadmeFrontmatter(content);
    this.db
      .prepare("UPDATE engrams SET title = ?, content = ?, tags_json = ?, project_slug = ?, created_at = ?, is_system_readme = ? WHERE engram_id = ?")
      .run(title, content, JSON.stringify(tags), projectSlug, new Date().toISOString(), isSysReadme ? 1 : 0, engramId);
    this.stmtDelFts.run(engramId);
    this.stmtDelFtsHuman.run(engramId);
    this.stmtDelFtsAi.run(engramId);
    this.stmtInsFts.run(engramId, title, content, tags.join(" "));
    this.invalidateCaches();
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
            lower(tags_json) LIKE '%"layer:ai-session"%' OR
            lower(tags_json) LIKE '%"layer:tool"%' OR
            lower(tags_json) LIKE '%"layer:subagent"%' OR
            lower(tags_json) LIKE '%"layer:system-event"%' OR
            lower(tags_json) LIKE '%"synthetic:test"%' OR
            lower(tags_json) LIKE '%"source:astral-router"%'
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
    if (this.digestCache && this.digestCache.version === this.writeVersion) {
      return this.digestCache.stats;
    }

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

    // Cap tool-friction scan to the latest 5,000 recent tool rows (30-day window) so digest stays fast at scale.
    const cutoffIso = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const toolRows = this.db
      .prepare(`
        SELECT content
        FROM engrams
        WHERE private = 0 AND redacted = 0
          AND (author_role = 'other' OR tags_json LIKE '%"layer:tool"%')
          AND created_at >= ?
        ORDER BY created_at DESC
        LIMIT ?
      `)
      .all(cutoffIso, DIGEST_TOOL_LIMIT) as Array<Record<string, unknown>>;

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

    const stats: DigestStats = {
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
    this.digestCache = { version: this.writeVersion, stats };
    return stats;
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
      ? this.db.prepare("SELECT COUNT(*) AS cnt FROM engrams WHERE private = 0 AND redacted = 0 AND is_system_readme = 0").get()
      : this.db.prepare("SELECT COUNT(*) AS cnt FROM engrams WHERE private = 0 AND redacted = 0 AND is_system_readme = 0 AND shelf = ?").get(shelf)) as Record<string, unknown>;
    const totalNodes = Number(countRow?.cnt ?? 0);

    const params: Array<string | number> = shelf === "all" ? [limit] : [shelf, limit];
    const rows = this.db
      .prepare(`
        SELECT engram_id, title, display_title, space_name, subproject, author_role, created_at, project_slug, tags_json
        FROM engrams
        WHERE private = 0 AND redacted = 0 AND is_system_readme = 0 ${shelfClause}
        ORDER BY created_at ASC
        LIMIT ?
      `)
      .all(...params) as Array<Record<string, unknown>>;

    const idSet = new Set(rows.map((r) => String(r.engram_id)));
    const edgeRows = this.db
      .prepare("SELECT source_id, target_id, relation, weight FROM synapses")
      .all() as Array<Record<string, unknown>>;

    const filteredEdges = edgeRows
      .filter((e) => idSet.has(String(e.source_id)) && idSet.has(String(e.target_id)))
      .map((e) => ({
        source_id: String(e.source_id),
        target_id: String(e.target_id),
        relation: e.relation as SynapseRelation,
        weight: Number(e.weight),
      }));

    const nodeIds = rows.map((r) => String(r.engram_id));
    const flowMap = computeNodeFlowMap(nodeIds, filteredEdges);
    const regionById = new Map<string, string>();
    const nowMs = Date.now();

    const nodes: GraphNode[] = rows.map((r, idx) => {
      const id = String(r.engram_id);
      const tags = JSON.parse(String(r.tags_json ?? "[]")) as string[];
      const placement = assignBrainPlacement(id, { tags, title: String(r.title) });
      regionById.set(id, placement.region);
      const flow = flowMap.get(id) ?? 1;
      return {
        engram_id: id,
        title: String(r.title),
        display_title: r.display_title ? String(r.display_title) : String(r.title),
        space_name: r.space_name ? String(r.space_name) : "Unsorted",
        subproject: r.subproject ? String(r.subproject) : null,
        author_role: r.author_role as AuthorRole,
        created_at: String(r.created_at),
        project_slug: r.project_slug ? String(r.project_slug) : null,
        spine_order: idx,
        branch_depth: r.author_role === "self" ? 0 : 1,
        lobe: placement.lobe,
        region: placement.region,
        slot_index: placement.slot_index,
        nerve: placement.nerve,
        murray_flow: computeMurrayWeight(1.0, flow),
        open_loop_bucket: classifyOpenLoopBucket(String(r.created_at), nowMs),
      };
    });

    const edges: GraphEdge[] = filteredEdges.map((e) => {
      const edgeFlow = Math.max(1, ((flowMap.get(e.source_id) ?? 1) + (flowMap.get(e.target_id) ?? 1)) / 2);
      const srcRegion = regionById.get(e.source_id) ?? "reticular_formation";
      const dstRegion = regionById.get(e.target_id) ?? "reticular_formation";
      return {
        ...e,
        murray_flow: computeMurrayWeight(e.weight, edgeFlow),
        tract_id: computeTractId(srcRegion, dstRegion),
      };
    });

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

  // --- Display Titles & Canonical Space Rollup ---
  listAllEngramsForTitleBackfill(): Array<{
    engram_id: string;
    author_role: AuthorRole;
    shelf: Shelf;
    source_platform: string;
    source_app: string | null;
    source_conversation_id: string | null;
    created_at: string;
    project_slug: string | null;
    title: string;
    content: string | null;
    tags: string[];
    display_title: string | null;
    space_name: string | null;
    subproject: string | null;
  }> {
    const rows = this.db
      .prepare(`
        SELECT
          engram_id, author_role, shelf, source_platform, source_app,
          source_conversation_id, created_at, project_slug, title, content,
          tags_json, display_title, space_name, subproject
        FROM engrams
        WHERE private = 0 AND redacted = 0
        ORDER BY created_at ASC, engram_id ASC
      `)
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      engram_id: String(r.engram_id),
      author_role: r.author_role as AuthorRole,
      shelf: (r.shelf as Shelf) ?? "kept",
      source_platform: String(r.source_platform),
      source_app: r.source_app ? String(r.source_app) : null,
      source_conversation_id: r.source_conversation_id ? String(r.source_conversation_id) : null,
      created_at: String(r.created_at),
      project_slug: r.project_slug ? String(r.project_slug) : null,
      title: String(r.title),
      content: r.content !== null ? String(r.content) : null,
      tags: JSON.parse(String(r.tags_json ?? "[]")) as string[],
      display_title: r.display_title ? String(r.display_title) : null,
      space_name: r.space_name ? String(r.space_name) : null,
      subproject: r.subproject ? String(r.subproject) : null,
    }));
  }

  batchUpdateDisplayMeta(
    updates: ReadonlyArray<{ engram_id: string; display_title: string; space_name: string; subproject: string | null }>,
  ): number {
    if (updates.length === 0) return 0;
    updates = withoutSecrets(updates);
    const stmt = this.db.prepare("UPDATE engrams SET display_title = ?, space_name = ?, subproject = ? WHERE engram_id = ?");
    this.withTransaction(() => {
      for (const u of updates) {
        stmt.run(u.display_title, u.space_name, u.subproject, u.engram_id);
      }
    });
    this.invalidateCaches();
    return updates.length;
  }

  getGraphNodesPage(options?: {
    limit?: number;
    offset?: number;
    shelf?: ShelfFilter;
    scope?: SearchScope;
    space_name?: string;
  }): {
    total: number;
    offset: number;
    limit: number;
    has_more: boolean;
    nodes: Array<Record<string, unknown>>;
  } {
    const rawLimit = options?.limit;
    const limit = rawLimit !== undefined && Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(Math.trunc(rawLimit), 500)
      : 50;
    const rawOffset = options?.offset;
    const offset = rawOffset !== undefined && Number.isFinite(rawOffset) && rawOffset >= 0
      ? Math.trunc(rawOffset)
      : 0;
    const shelf: ShelfFilter = options?.shelf ?? "kept";
    const scope: SearchScope = options?.scope ?? "all";
    const conds = ["e.private = 0", "e.redacted = 0", "e.is_system_readme = 0"];
    const params: Array<string | number> = [];

    if (shelf !== "all") {
      conds.push("e.shelf = ?");
      params.push(shelf);
    }
    if (scope === "personal") {
      conds.push("e.shelf = 'kept'");
      conds.push("e.author_role = 'self'");
      conds.push(EXCLUDE_SYS_README_TAGS_SQL("e"));
      conds.push(PERSONAL_SCOPE_EXCLUDE_SQL("e"));
      conds.push("(p.engram_id IS NULL OR p.origin IN ('origin:own', 'origin:own-reused') OR (p.human_delta IS NOT NULL AND trim(p.human_delta) != ''))");
      conds.push("(p.engram_id IS NOT NULL OR (lower(e.tags_json) NOT LIKE '%\"origin:ai-drafted-pasted\"%' AND lower(e.tags_json) NOT LIKE '%\"origin:external-pasted\"%'))");
    } else if (scope === "ai-ops") {
      conds.push(AI_OPS_MATCH_SQL("e"));
    }
    if (options?.space_name) {
      conds.push("e.space_name = ?");
      params.push(options.space_name);
    }

    const where = conds.join(" AND ");
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS c FROM engrams e LEFT JOIN engram_provenance p ON p.engram_id = e.engram_id WHERE ${where}`)
      .get(...params) as { c?: number } | undefined;
    const total = Number(countRow?.c ?? 0);

    const rows = this.db
      .prepare(`
        SELECT
          e.engram_id, e.title, e.display_title, e.space_name, e.subproject,
          e.author_role, e.shelf, e.created_at, e.project_slug, e.tags_json,
          p.origin
        FROM engrams e
        LEFT JOIN engram_provenance p ON p.engram_id = e.engram_id
        WHERE ${where}
        ORDER BY e.created_at DESC, e.engram_id DESC
        LIMIT ? OFFSET ?
      `)
      .all(...params, limit, offset) as Array<Record<string, unknown>>;

    const idSet = new Set(rows.map((r) => String(r.engram_id)));
    const edgeRows = this.db
      .prepare("SELECT source_id, target_id FROM synapses")
      .all() as Array<{ source_id?: string; target_id?: string }>;
    const flowMap = computeNodeFlowMap(
      [...idSet],
      edgeRows
        .filter((e) => e.source_id && e.target_id && (idSet.has(e.source_id) || idSet.has(e.target_id)))
        .map((e) => ({ source_id: String(e.source_id), target_id: String(e.target_id) })),
    );
    const nowMs = Date.now();

    const nodes = rows.map((r) => {
      const id = String(r.engram_id);
      const tags = JSON.parse(String(r.tags_json ?? "[]")) as string[];
      const displayTitle = r.display_title ? String(r.display_title) : String(r.title);
      const placement = assignBrainPlacement(id, { tags, title: displayTitle });
      const flow = flowMap.get(id) ?? 1;
      return {
        engram_id: id,
        title: String(r.title),
        display_title: displayTitle,
        space_name: r.space_name ? String(r.space_name) : "Unsorted",
        subproject: r.subproject ? String(r.subproject) : null,
        author_role: r.author_role as AuthorRole,
        shelf: (r.shelf as Shelf) ?? "kept",
        created_at: String(r.created_at),
        project_slug: r.project_slug ? String(r.project_slug) : null,
        lobe: placement.lobe,
        region: placement.region,
        slot_index: placement.slot_index,
        nerve: placement.nerve,
        murray_flow: computeMurrayWeight(1.0, flow),
        open_loop_bucket: classifyOpenLoopBucket(String(r.created_at), nowMs),
        origin: r.origin ? String(r.origin) : null,
        tags,
      };
    });

    return {
      total,
      offset,
      limit,
      has_more: offset + nodes.length < total,
      nodes,
    };
  }

  // --- Folios ---
  saveFolio(folio: Folio): void {
    folio = withoutSecrets(folio);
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
    // What is proposed is saved, so it is saved without keys.
    p = withoutSecrets(p);
    this.db
      .prepare(`
        INSERT OR REPLACE INTO proposals (proposal_id, client_id, action, status, created_at, decision_note, decided_at, person_said, payload_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        p.proposal_id,
        p.client_id,
        p.action,
        p.status,
        p.created_at,
        p.decision_note ?? null,
        p.decided_at ?? null,
        p.person_said ?? null,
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
      ...(r.person_said ? { person_said: String(r.person_said) } : {}),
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
      ...(r.person_said ? { person_said: String(r.person_said) } : {}),
      payload: JSON.parse(String(r.payload_json)) as Record<string, unknown>,
    }));
  }

  // --- Agent Audit ("Given to Agents") ---
  logAudit(entry: Omit<AuditEntry, "id">): void {
    const destStatus: DestinationStatus = entry.destination_status ?? this.getClientDestinationStatus(entry.client_id);
    this.db
      .prepare(`
        INSERT INTO agent_audit (timestamp, client_id, tier, tool_or_resource, allowed, reason, returned_ids_json, destination_status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        entry.timestamp,
        entry.client_id,
        entry.tier,
        entry.tool_or_resource,
        entry.allowed ? 1 : 0,
        entry.reason,
        JSON.stringify(entry.returned_ids),
        destStatus,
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
      destination_status: (r.destination_status ? String(r.destination_status) : "local") as DestinationStatus,
    }));
  }

  // --- Meta table (Privacy Firewall & Destination Status) ---
  getMeta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as Record<string, unknown> | undefined;
    return row ? String(row.value) : null;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, value);
  }

  getRedactNamesOnRead(): boolean {
    return this.getMeta("redact_names_on_read") === "true";
  }

  setRedactNamesOnRead(enabled: boolean): void {
    this.setMeta("redact_names_on_read", enabled ? "true" : "false");
  }

  getClientDestinationStatus(clientId: string): DestinationStatus {
    const raw = this.getMeta(`dest_status:${clientId}`);
    if (raw === null) return "local";
    if (raw === "local" || raw === "approved" || raw === "needs_approval" || raw === "disabled") return raw;
    // Fail closed when stored destination status is corrupt or unrecognized.
    return "needs_approval";
  }

  setClientDestinationStatus(clientId: string, status: DestinationStatus): void {
    this.setMeta(`dest_status:${clientId}`, status);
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

  countPersonalEngrams(opts?: { includeSystemReadmes?: boolean }): number {
    const includeSys = opts?.includeSystemReadmes === true;
    const row = (includeSys
      ? this.db
          .prepare("SELECT COUNT(*) AS cnt FROM engrams WHERE private = 0 AND redacted = 0 AND lower(tags_json) NOT LIKE '%\"layer:tool\"%'")
          .get()
      : this.db
          .prepare(`
            SELECT COUNT(*) AS cnt
            FROM engrams e
            WHERE e.private = 0 AND e.redacted = 0 AND e.is_system_readme = 0
              AND lower(e.tags_json) NOT LIKE '%"layer:tool"%'
              AND ${EXCLUDE_SYS_README_TAGS_SQL("e")}
          `)
          .get()) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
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
