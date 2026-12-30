import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AuthorRole,
  CortexConfig,
  FolioSection,
  IngestSessionInput,
  IpcCommand,
  IpcEnvelope,
  PermissionTier,
  Proposal,
  SaveResearchInput,
  ShelfFilter,
  SynapseRelation,
} from "../types.js";
import type { PartitionedLedger } from "../ledger/store.js";
import type { CortexIndex } from "../index/sqlite.js";
import type { CortexEngine, RegisterArtifactInput } from "../engine.js";
import { defaultAiSessionsDir } from "../ingest/adapters/index.js";
import { makeProposalId } from "../ledger/ulid.js";
import { renderFolioMarkdown, verifyFolioCitations } from "../folio/folio.js";
import {
  applySyncBatch,
  buildSyncBrief,
  SynapseEventBus,
  type ApplySyncInput,
} from "../workers/tier5-sync.js";

const TIER_RANK: Record<PermissionTier, number> = {
  read: 1,
  suggest: 2,
  write: 3,
};

export interface ClientContext {
  client_id: string;
  tier: PermissionTier;
}

export interface PolicyResponse<T = unknown> {
  ok: boolean;
  error?: string;
  message?: string;
  data?: T;
}

/** Records opened within this time of each other count as used together. */
const SITTING_MS = 30 * 60_000;
const SITTING_RECORDS = 4;

export class McpPolicyService {
  private readonly ipcLog: IpcEnvelope[] = [];
  /** The last records each client opened, in memory only. */
  private readonly opened = new Map<string, Array<{ id: string; at: number }>>();
  private readonly resourceCache = new Map<string, { mtimeMs: number; mimeType: string; text: string }>();
  readonly synapseBus = new SynapseEventBus();

  constructor(
    private readonly config: CortexConfig,
    private readonly ledger: PartitionedLedger,
    private readonly index: CortexIndex,
    private readonly engine?: CortexEngine,
  ) {}

  getIpcLog(): IpcEnvelope[] {
    return [...this.ipcLog];
  }

  private guard(
    ctx: ClientContext,
    requiredTier: PermissionTier,
    target: string,
    mode: "read" | "write" = "read",
  ): PolicyResponse | null {
    if (mode === "read" && this.index.getReadingOff()) {
      this.index.logAudit({
        timestamp: new Date().toISOString(),
        client_id: ctx.client_id,
        tier: ctx.tier,
        tool_or_resource: target,
        allowed: false,
        reason: "READING_OFF",
        returned_ids: [],
      });
      return {
        ok: false,
        error: "READING_OFF",
        message: "Cortex reading is globally disabled (fail-closed kill switch active).",
      };
    }

    if (mode === "write" && this.index.getWritingOff()) {
      this.index.logAudit({
        timestamp: new Date().toISOString(),
        client_id: ctx.client_id,
        tier: ctx.tier,
        tool_or_resource: target,
        allowed: false,
        reason: "WRITING_OFF",
        returned_ids: [],
      });
      return {
        ok: false,
        error: "WRITING_OFF",
        message: "Cortex writing is globally disabled (fail-closed kill switch active).",
      };
    }

    const clientRank = Object.hasOwn(TIER_RANK, ctx.tier) ? TIER_RANK[ctx.tier] : undefined;
    const reqRank = Object.hasOwn(TIER_RANK, requiredTier) ? TIER_RANK[requiredTier] : undefined;
    if (clientRank === undefined || reqRank === undefined || clientRank < reqRank) {
      this.index.logAudit({
        timestamp: new Date().toISOString(),
        client_id: ctx.client_id,
        tier: ctx.tier,
        tool_or_resource: target,
        allowed: false,
        reason: clientRank === undefined
          ? `INVALID_TIER: unknown client tier "${String(ctx.tier)}"`
          : `INSUFFICIENT_TIER: requires ${requiredTier}, client has ${ctx.tier}`,
        returned_ids: [],
      });
      return {
        ok: false,
        error: "INSUFFICIENT_TIER",
        message: clientRank === undefined
          ? `Client "${ctx.client_id}" has invalid tier "${String(ctx.tier)}".`
          : `Client "${ctx.client_id}" tier "${ctx.tier}" lacks required tier "${requiredTier}".`,
      };
    }

    return null;
  }

  private recordAllow(ctx: ClientContext, target: string, returnedIds: string[] = []): void {
    this.index.logAudit({
      timestamp: new Date().toISOString(),
      client_id: ctx.client_id,
      tier: ctx.tier,
      tool_or_resource: target,
      allowed: true,
      reason: "OK",
      returned_ids: returnedIds,
    });
    if (returnedIds.length > 0) {
      this.synapseBus.emit(target, ctx.client_id, returnedIds);
    }
  }

  /**
   * Opening a record ties it to the few opened just before. Being listed in a search does not count, or whatever is found
   * often would be tied to everything. Nothing is learned while writing is off.
   */
  private learnFromOpening(ctx: ClientContext, id: string): void {
    if (this.index.getWritingOff()) return;
    const now = Date.now();
    const recent = (this.opened.get(ctx.client_id) ?? []).filter((o) => o.id !== id && now - o.at < SITTING_MS);
    const again = this.opened.get(ctx.client_id)?.at(-1)?.id === id;
    if (!again) for (const o of recent) this.index.noteUsedTogether(o.id, id, now);
    this.opened.set(ctx.client_id, [...recent, { id, at: now }].slice(-SITTING_RECORDS));
  }

  // --- Group 1: Search & Retrieve (read) ---
  search(
    ctx: ClientContext,
    args: {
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
    },
  ): PolicyResponse {
    const denied = this.guard(ctx, "read", "cortex_search", "read");
    if (denied) return denied;
    const mode = args.mode ?? "compact";
    const hits = this.index.search({ ...args, mode });
    this.recordAllow(ctx, "cortex_search", hits.map((h) => h.engram_id));
    if (mode === "compact") {
      const compactHits = hits.map((h) => ({
        engram_id: h.engram_id,
        title: h.title,
        snippet: h.snippet.slice(0, 160),
        author_role: h.author_role,
        shelf: h.shelf,
        source_app: h.source_app ?? h.source_platform,
        created_at: h.created_at,
        project_slug: h.project_slug,
        score: Number(h.score.toFixed(3)),
      }));
      return { ok: true, data: { hits: compactHits, count: compactHits.length, mode } };
    }
    return { ok: true, data: { hits, count: hits.length, mode } };
  }

  getEngram(ctx: ClientContext, engramId: string): PolicyResponse {
    const denied = this.guard(ctx, "read", "cortex_get_engram");
    if (denied) return denied;
    const row = this.index.getPublicEngram(engramId);
    if (!row) {
      this.recordAllow(ctx, "cortex_get_engram", []);
      return { ok: false, error: "NOT_FOUND_OR_RESTRICTED", message: "Engram not found, private, or redacted." };
    }
    this.recordAllow(ctx, "cortex_get_engram", [engramId]);
    this.learnFromOpening(ctx, engramId);
    return { ok: true, data: row };
  }

  getFolio(ctx: ClientContext, folioId: string): PolicyResponse {
    const denied = this.guard(ctx, "read", "cortex_get_folio");
    if (denied) return denied;
    const folio = this.index.getFolio(folioId);
    if (!folio) {
      this.recordAllow(ctx, "cortex_get_folio", []);
      return { ok: false, error: "NOT_FOUND", message: `Folio "${folioId}" not found.` };
    }
    this.recordAllow(ctx, "cortex_get_folio", [folio.folio_id]);
    return { ok: true, data: { folio, markdown: renderFolioMarkdown(folio) } };
  }

  // --- Group 2: Graph & Proof Verification (read) ---
  graphNeighbors(
    ctx: ClientContext,
    args: { engram_id: string; relation?: SynapseRelation; depth?: number },
  ): PolicyResponse {
    const denied = this.guard(ctx, "read", "cortex_graph_neighbors");
    if (denied) return denied;
    const rawDepth = args.depth ?? 1;
    const depth = Math.min(3, Math.max(1, Number.isFinite(rawDepth) ? Math.trunc(rawDepth) : 1));
    const edges = this.index.getNeighbors(args.engram_id, args.relation, undefined, depth);
    const ids = [...new Set(edges.flatMap((e) => [e.source_id, e.target_id]))];
    this.recordAllow(ctx, "cortex_graph_neighbors", ids);
    return { ok: true, data: { engram_id: args.engram_id, depth, edges } };
  }

  verifyProof(ctx: ClientContext, args?: { author_role?: AuthorRole; engram_id?: string }): PolicyResponse {
    const denied = this.guard(ctx, "read", "cortex_verify_proof");
    if (denied) return denied;
    if (args?.engram_id) {
      const eng = this.ledger.getById(args.engram_id);
      if (!eng || eng.private) {
        this.recordAllow(ctx, "cortex_verify_proof", []);
        return { ok: false, error: "NOT_FOUND_OR_RESTRICTED", message: "Engram not found or restricted." };
      }
      const partition = this.ledger.verifyPartition(eng.author_role);
      const otsPath = eng.crypto.ots_proof_path ?? null;
      const otsExists = otsPath ? existsSync(otsPath) : false;
      const merkleValid = !eng.crypto.merkle_batch_id || (otsPath !== null && otsExists);
      const allValid = partition.valid && merkleValid;
      this.recordAllow(ctx, "cortex_verify_proof", [eng.engram_id]);
      return {
        ok: true,
        data: {
          all_valid: allValid,
          engram_id: eng.engram_id,
          author_role: eng.author_role,
          partition_valid: partition.valid,
          payload_hash: eng.crypto.payload_hash,
          prev_hash: eng.crypto.prev_hash,
          envelope_hash: eng.crypto.envelope_hash,
          merkle_batch_id: eng.crypto.merkle_batch_id ?? null,
          ots_proof_path: otsPath ? basename(otsPath) : null,
          ots_proof_exists: otsExists,
          partitions: [partition],
        },
      };
    }
    const results = args?.author_role ? [this.ledger.verifyPartition(args.author_role)] : this.ledger.verifyAll();
    this.recordAllow(ctx, "cortex_verify_proof", []);
    return { ok: true, data: { all_valid: results.every((r) => r.valid), partitions: results } };
  }

  // --- Group 3: Memoria 3D UI/Graph Control IPC (suggest) ---
  uiCommand(ctx: ClientContext, command: IpcCommand, payload: Record<string, unknown>): PolicyResponse {
    const denied = this.guard(ctx, "suggest", "cortex_ui_command");
    if (denied) return denied;
    const env: IpcEnvelope = {
      ipc_version: "1.2.0",
      request_id: makeProposalId(),
      timestamp: new Date().toISOString(),
      command,
      payload,
    };
    this.ipcLog.push(env);
    this.recordAllow(ctx, "cortex_ui_command", []);
    return { ok: true, data: env };
  }

  spineSnapshot(ctx: ClientContext, limit = 100, shelf: ShelfFilter = "kept"): PolicyResponse {
    const denied = this.guard(ctx, "suggest", "cortex_spine_snapshot", "read");
    if (denied) return denied;
    const snap = this.index.getSpineSnapshot(limit, shelf);
    this.recordAllow(ctx, "cortex_spine_snapshot", snap.nodes.map((n) => n.engram_id));
    return { ok: true, data: snap };
  }

  // --- Group 4: Append-Only Captures (Scenario A & B) + HITL Gated Proposals ---
  saveResearch(ctx: ClientContext, input: SaveResearchInput): PolicyResponse {
    const denied = this.guard(ctx, "write", "cortex_save_research", "write");
    if (denied) return denied;
    if (!this.engine) {
      return { ok: false, error: "ENGINE_UNAVAILABLE", message: "Cortex engine reference not bound." };
    }
    const res = this.engine.saveResearch(input, ctx.client_id);
    this.recordAllow(ctx, "cortex_save_research", [res.self_engram_id, res.ai_engram_id]);
    return { ok: true, data: res };
  }

  ingestSession(ctx: ClientContext, input: IngestSessionInput): PolicyResponse {
    const denied = this.guard(ctx, "write", "cortex_ingest_session", "write");
    if (denied) return denied;
    if (!this.engine) {
      return { ok: false, error: "ENGINE_UNAVAILABLE", message: "Cortex engine reference not bound." };
    }
    const res = this.engine.ingestSession(input);
    this.recordAllow(ctx, "cortex_ingest_session", res.ingested_ids);
    return { ok: true, data: res };
  }

  registerArtifact(ctx: ClientContext, input: RegisterArtifactInput): PolicyResponse {
    const denied = this.guard(ctx, "write", "artifact_register", "write");
    if (denied) return denied;
    if (!this.engine) {
      return { ok: false, error: "ENGINE_UNAVAILABLE", message: "Cortex engine reference not bound." };
    }
    const res = this.engine.registerArtifact(input);
    this.recordAllow(ctx, "artifact_register", [res.engram_id]);
    return { ok: true, data: res };
  }

  proposeEngram(
    ctx: ClientContext,
    payload: { title: string; content: string; author_role: AuthorRole; project_slug?: string; tags?: string[] },
  ): PolicyResponse {
    const denied = this.guard(ctx, "write", "cortex_propose_engram", "write");
    if (denied) return denied;
    const proposal: Proposal = {
      proposal_id: makeProposalId(),
      client_id: ctx.client_id,
      action: "append_engram",
      status: "pending",
      created_at: new Date().toISOString(),
      payload,
    };
    this.index.saveProposal(proposal);
    this.recordAllow(ctx, "cortex_propose_engram", [proposal.proposal_id]);
    return { ok: true, data: proposal };
  }

  proposeFolioUpdate(ctx: ClientContext, payload: { folio_id: string; sections: FolioSection[] }): PolicyResponse {
    const denied = this.guard(ctx, "write", "cortex_propose_folio_update", "write");
    if (denied) return denied;
    const check = verifyFolioCitations(payload.sections, (id) => this.ledger.getById(id));
    if (!check.valid) {
      this.index.logAudit({
        timestamp: new Date().toISOString(),
        client_id: ctx.client_id,
        tier: ctx.tier,
        tool_or_resource: "cortex_propose_folio_update",
        allowed: false,
        reason: `CITATION_REJECTED: ${check.errors[0]}`,
        returned_ids: [],
      });
      return { ok: false, error: "CITATION_REJECTED", message: check.errors.join("; ") };
    }
    const proposal: Proposal = {
      proposal_id: makeProposalId(),
      client_id: ctx.client_id,
      action: "update_folio",
      status: "pending",
      created_at: new Date().toISOString(),
      payload,
    };
    this.index.saveProposal(proposal);
    this.recordAllow(ctx, "cortex_propose_folio_update", [proposal.proposal_id]);
    return { ok: true, data: proposal };
  }

  listProposals(ctx: ClientContext, status?: "pending" | "approved" | "rejected"): PolicyResponse {
    const denied = this.guard(ctx, "write", "cortex_list_proposals");
    if (denied) return denied;
    const proposals = this.index.listProposals(status);
    this.recordAllow(ctx, "cortex_list_proposals", proposals.map((p) => p.proposal_id));
    return { ok: true, data: { proposals } };
  }

  // --- Tier 5 Composite Sync Tools (cortex_sync_brief, cortex_apply_sync) ---
  syncBrief(ctx: ClientContext, options?: { limit?: number }): PolicyResponse {
    const denied = this.guard(ctx, "read", "cortex_sync_brief", "read");
    if (denied) return denied;
    if (!this.engine) {
      return { ok: false, error: "ENGINE_UNAVAILABLE", message: "Cortex engine reference not bound." };
    }
    const brief = buildSyncBrief(this.engine, options);
    const touchedIds = [
      ...brief.orphans.map((o) => o.engram_id),
      ...brief.recent_self.map((r) => r.engram_id),
    ];
    this.recordAllow(ctx, "cortex_sync_brief", touchedIds);
    return { ok: true, data: brief };
  }

  applySync(ctx: ClientContext, input: ApplySyncInput): PolicyResponse {
    const denied = this.guard(ctx, "write", "cortex_apply_sync", "write");
    if (denied) return denied;
    if (!this.engine) {
      return { ok: false, error: "ENGINE_UNAVAILABLE", message: "Cortex engine reference not bound." };
    }
    const res = applySyncBatch(this.engine, ctx.client_id, input);
    this.recordAllow(ctx, "cortex_apply_sync", res.touched_node_ids);
    return { ok: true, data: res };
  }

  // --- Read-Only cortex:// MCP Resources (mcpfs compatible, <2s SLA) ---
  readResource(ctx: ClientContext, uri: string): PolicyResponse<{ mimeType: string; text: string }> {
    const denied = this.guard(ctx, "read", uri);
    if (denied) return denied as PolicyResponse<{ mimeType: string; text: string }>;

    if (uri === "cortex://status") {
      const payload = {
        status: "ok",
        router_mode: this.config.routerMode,
        reading_off: this.index.getReadingOff(),
        writing_off: this.index.getWritingOff(),
        counts: this.index.getCounts(),
      };
      this.recordAllow(ctx, uri, []);
      return { ok: true, data: { mimeType: "application/json", text: JSON.stringify(payload, null, 2) } };
    }

    if (uri === "cortex://engrams") {
      const rows = this.index.queryChronological({ limit: 200 });
      this.recordAllow(ctx, uri, rows.map((r) => String(r.engram_id)));
      return { ok: true, data: { mimeType: "application/json", text: JSON.stringify(rows, null, 2) } };
    }

    if (uri.startsWith("cortex://engram/")) {
      const id = uri.slice("cortex://engram/".length);
      const row = this.index.getPublicEngram(id);
      if (!row) {
        this.recordAllow(ctx, uri, []);
        return { ok: false, error: "NOT_FOUND_OR_RESTRICTED", message: "Engram not found, private, or redacted." };
      }
      this.recordAllow(ctx, uri, [id]);
      return { ok: true, data: { mimeType: "application/json", text: JSON.stringify(row, null, 2) } };
    }

    if (uri === "cortex://folios") {
      const folios = this.index.listFolios().map((f) => ({
        folio_id: f.folio_id,
        title: f.title,
        intent: f.intent,
        status: f.status,
        project_slug: f.project_slug,
        updated_at: f.updated_at,
      }));
      this.recordAllow(ctx, uri, folios.map((f) => f.folio_id));
      return { ok: true, data: { mimeType: "application/json", text: JSON.stringify(folios, null, 2) } };
    }

    if (uri.startsWith("cortex://folio/")) {
      const slug = uri.slice("cortex://folio/".length);
      const folio = this.index.getFolio(slug);
      if (!folio) {
        this.recordAllow(ctx, uri, []);
        return { ok: false, error: "NOT_FOUND", message: `Folio "${slug}" not found.` };
      }
      this.recordAllow(ctx, uri, [folio.folio_id]);
      return { ok: true, data: { mimeType: "text/markdown", text: renderFolioMarkdown(folio) } };
    }

    if (uri === "cortex://graph/spine") {
      const snap = this.index.getSpineSnapshot(200);
      this.recordAllow(ctx, uri, snap.nodes.map((n) => n.engram_id));
      return { ok: true, data: { mimeType: "application/json", text: JSON.stringify(snap, null, 2) } };
    }

    if (uri === "cortex://projects") {
      const projects = this.index.listProjectsSummary(50);
      this.recordAllow(ctx, uri, []);
      return { ok: true, data: { mimeType: "application/json", text: JSON.stringify({ projects }, null, 2) } };
    }

    const handoffMatch = /^cortex:\/\/project\/([a-z0-9._-]+)\/handoff$/i.exec(uri);
    if (handoffMatch) {
      const slug = handoffMatch[1]!.toLowerCase();
      const handoffDir = join(defaultAiSessionsDir(), "handoffs");
      const mdPath = join(handoffDir, `${slug}.md`);
      const jsonPath = join(handoffDir, `${slug}.json`);
      const target = existsSync(mdPath) ? mdPath : existsSync(jsonPath) ? jsonPath : null;
      if (!target) {
        this.recordAllow(ctx, uri, []);
        return { ok: true, data: { mimeType: "text/markdown", text: `# Handoff (${slug})\nNo active handoff file.\n` } };
      }
      const mtimeMs = statSync(target).mtimeMs;
      const cached = this.resourceCache.get(uri);
      if (cached && cached.mtimeMs === mtimeMs) {
        this.recordAllow(ctx, uri, []);
        return { ok: true, data: { mimeType: cached.mimeType, text: cached.text } };
      }
      const text = readFileSync(target, "utf8").slice(0, 1500);
      const mimeType = target.endsWith(".json") ? "application/json" : "text/markdown";
      this.resourceCache.set(uri, { mtimeMs, mimeType, text });
      this.recordAllow(ctx, uri, []);
      return { ok: true, data: { mimeType, text } };
    }

    const artMatch = /^cortex:\/\/project\/([a-z0-9._-]+)\/artifacts$/i.exec(uri);
    if (artMatch) {
      const slug = artMatch[1]!.toLowerCase();
      const artifacts = this.index.listArtifacts(slug, 50).map((a) => {
        let parsed: Record<string, unknown> = {};
        try { parsed = JSON.parse(a.content) as Record<string, unknown>; } catch { /* raw */ }
        return { engram_id: a.engram_id, title: a.title, created_at: a.created_at, ...parsed };
      });
      this.recordAllow(ctx, uri, artifacts.map((a) => a.engram_id));
      return { ok: true, data: { mimeType: "application/json", text: JSON.stringify({ project_slug: slug, count: artifacts.length, artifacts }, null, 2) } };
    }

    if (uri === "cortex://digests/summary") {
      const digestsDir = join(defaultAiSessionsDir(), "digests");
      const files = ["sessions-index.json", "project-activity.md", "tool-friction.md"];
      let maxMtime = 0;
      const present: string[] = [];
      for (const f of files) {
        const p = join(digestsDir, f);
        if (existsSync(p)) {
          present.push(p);
          maxMtime = Math.max(maxMtime, statSync(p).mtimeMs);
        }
      }
      const cached = this.resourceCache.get(uri);
      if (cached && maxMtime > 0 && cached.mtimeMs === maxMtime) {
        this.recordAllow(ctx, uri, []);
        return { ok: true, data: { mimeType: cached.mimeType, text: cached.text } };
      }
      const parts = present.map((p) => `## ${basename(p)}\n${readFileSync(p, "utf8").slice(0, 1800)}`);
      const text = parts.length ? parts.join("\n\n---\n\n") : JSON.stringify(this.index.getDigestStats(), null, 2);
      const mimeType = parts.length ? "text/markdown" : "application/json";
      if (maxMtime > 0) this.resourceCache.set(uri, { mtimeMs: maxMtime, mimeType, text });
      this.recordAllow(ctx, uri, []);
      return { ok: true, data: { mimeType, text } };
    }

    if (uri === "cortex://bus/inbox") {
      const busPath = join(defaultAiSessionsDir(), "bus", "bus.sqlite");
      let messages: Array<Record<string, unknown>> = [];
      if (existsSync(busPath)) {
        let busDb: DatabaseSync | undefined;
        try {
          busDb = new DatabaseSync(busPath, { readOnly: true });
          busDb.exec("PRAGMA busy_timeout = 500;");
          messages = busDb
            .prepare(`
              SELECT id, sender, recipient, project_slug, intent, status, created_at, expires_at, substr(payload_json, 1, 240) AS payload_preview
              FROM bus_messages
              WHERE status = 'open' AND (expires_at IS NULL OR expires_at > ?)
              ORDER BY created_at DESC
              LIMIT 30
            `)
            .all(new Date().toISOString()) as Array<Record<string, unknown>>;
        } catch {
          messages = [];
        } finally {
          try { busDb?.close(); } catch { /* ignore */ }
        }
      }
      this.recordAllow(ctx, uri, []);
      return { ok: true, data: { mimeType: "application/json", text: JSON.stringify({ count: messages.length, messages }, null, 2) } };
    }

    return { ok: false, error: "UNKNOWN_RESOURCE", message: `Unsupported resource URI: ${uri}` };
  }
}
