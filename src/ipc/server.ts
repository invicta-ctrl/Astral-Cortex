// Owner-only Desktop <-> Cortex IPC over newline-delimited JSON-RPC 2.0 on child-process stdio.
// Zero open localhost TCP ports. Handles owner-only proposal_approve / proposal_reject.
import { asShown } from "../secrets.js";
import { createInterface } from "node:readline";
import type { CortexEngine } from "../engine.js";
import { verifyFolioCitations } from "../folio/folio.js";
import { makeProposalId } from "../ledger/ulid.js";
import { enforcePlasticityGuardrails, updateHebbianWeight, type PlasticEdge } from "../math/plasticity.js";
import { redactProperNames } from "../mcp/policy.js";
import { appendSyncMeta } from "../workers/tier5-sync.js";
import type { AuthorRole, FolioIntent, FolioSection, Proposal, SearchScope, ShelfFilter, SynapseRelation } from "../types.js";

const ENGRAM_ID_RE = /^eng_[0-9A-HJKMNP-TV-Z]{26}$/;
const VALID_RELATIONS = new Set<SynapseRelation>(["authored", "provenance", "inferred"]);
const VALID_PROPOSAL_ACTIONS = new Set<Proposal["action"]>(["append_engram", "link_synapse", "update_folio", "redact_engram"]);

export interface IpcHooks {
  setSynapseStream?: (enabled: boolean) => boolean;
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: string | number;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** Every answer leaves without keys: an index filled by an earlier build can still hold some. */
export function handleIpcRequest(engine: CortexEngine, req: JsonRpcRequest, hooks?: IpcHooks): JsonRpcResponse {
  const response = answer(engine, req, hooks);
  return response.result === undefined ? response : { ...response, result: asShown(response.result) };
}

function answer(engine: CortexEngine, req: JsonRpcRequest, hooks?: IpcHooks): JsonRpcResponse {
  const params = req.params ?? {};

  try {
    switch (req.method) {
      case "stage_proposal": {
        const action = String(params.action ?? "") as Proposal["action"];
        if (!VALID_PROPOSAL_ACTIONS.has(action)) {
          return { jsonrpc: "2.0", id: req.id, error: { code: -32602, message: `Invalid proposal action: "${action}"` } };
        }
        if (!params.payload || typeof params.payload !== "object" || Array.isArray(params.payload)) {
          return { jsonrpc: "2.0", id: req.id, error: { code: -32602, message: "proposal payload must be an object" } };
        }
        const payload = params.payload as Record<string, unknown>;
        if (action === "update_folio" && Array.isArray(payload.sections)) {
          const check = verifyFolioCitations(payload.sections as FolioSection[], (id) => engine.index.getCitationMeta(id));
          if (!check.valid) {
            return { jsonrpc: "2.0", id: req.id, error: { code: -32602, message: check.errors.join("; ") } };
          }
        }
        const personSaid = typeof params.person_said === "string"
          ? params.person_said
          : typeof payload.person_said === "string"
            ? payload.person_said
            : undefined;
        const proposal: Proposal = {
          proposal_id: makeProposalId(),
          client_id: typeof params.client_id === "string" && params.client_id.trim() ? params.client_id.trim() : "owner-desktop-ipc",
          action,
          status: "pending",
          created_at: new Date().toISOString(),
          ...(personSaid !== undefined ? { person_said: personSaid } : {}),
          payload,
        };
        engine.index.saveProposal(proposal);
        return { jsonrpc: "2.0", id: req.id, result: { proposal } };
      }

      case "proposal_approve": {
        const proposalId = String(params.proposal_id ?? "");
        const note = typeof params.note === "string" ? params.note : null;
        if (!/^prop_[0-9A-HJKMNP-TV-Z]{26}$/.test(proposalId)) {
          return { jsonrpc: "2.0", id: req.id, error: { code: -32602, message: "Invalid proposal_id" } };
        }
        const prop = engine.index.getProposal(proposalId);
        if (!prop) {
          return { jsonrpc: "2.0", id: req.id, error: { code: -32004, message: `Proposal not found: ${proposalId}` } };
        }
        if (prop.status !== "pending") {
          return { jsonrpc: "2.0", id: req.id, error: { code: -32009, message: `Proposal ${proposalId} is already ${prop.status}` } };
        }

        let applied: Record<string, unknown> = {};
        if (prop.action === "append_engram") {
          const p = prop.payload as {
            title: string;
            content: string;
            author_role: AuthorRole;
            project_slug?: string;
            tags?: string[];
          };
          const eng = engine.append({
            author_role: p.author_role,
            shelf: "kept",
            source_platform: "memoria",
            title: p.title,
            content: p.content,
            project_slug: p.project_slug ?? null,
            tags: p.tags ?? [],
          });
          applied = { engram_id: eng.engram_id };
        } else if (prop.action === "update_folio") {
          const p = prop.payload as {
            folio_id: string;
            title?: string;
            intent?: FolioIntent;
            project_slug?: string | null;
            sections: FolioSection[];
          };
          const slug = p.folio_id.replace(/^fol_/, "");
          const folio = engine.createFolio({
            slug,
            title: p.title ?? slug,
            intent: p.intent ?? "research",
            project_slug: p.project_slug ?? null,
            sections: p.sections,
          });
          applied = { folio_id: folio.folio_id, status: folio.status, export_path: folio.export_path };
        } else if (prop.action === "redact_engram") {
          const engramId = String(prop.payload.engram_id ?? "");
          const red = engine.redact(engramId);
          applied = { engram_id: red.engram_id, redacted: red.redacted };
        } else if (prop.action === "link_synapse") {
          const sourceId = String(prop.payload.source_id ?? "");
          const targetId = String(prop.payload.target_id ?? "");
          const relation = String(prop.payload.relation ?? "") as SynapseRelation;
          const rawWeight = prop.payload.weight === undefined ? 0.5 : Number(prop.payload.weight);
          if (!ENGRAM_ID_RE.test(sourceId) || !ENGRAM_ID_RE.test(targetId) || !VALID_RELATIONS.has(relation) || !Number.isFinite(rawWeight) || rawWeight < 0 || rawWeight > 1) {
            return { jsonrpc: "2.0", id: req.id, error: { code: -32602, message: "Invalid link_synapse payload" } };
          }
          const src = engine.index.getCitationMeta(sourceId);
          const dst = engine.index.getCitationMeta(targetId);
          if (!src || !dst || src.private || dst.private || src.redacted || dst.redacted) {
            return { jsonrpc: "2.0", id: req.id, error: { code: -32004, message: "link_synapse source or target Engram missing or restricted" } };
          }
          const bounded = relation === "authored"
            ? rawWeight
            : updateHebbianWeight(rawWeight, {
                dt: 0,
                reward: 0.5,
                sourceRole: src.author_role,
                targetRole: dst.author_role,
                relation,
              });
          const existingEdges: PlasticEdge[] = engine.index
            .getWrittenNeighbors(sourceId)
            .filter((e) => e.source_id === sourceId && !(e.target_id === targetId && e.relation === relation))
            .map((e) => {
              const targetMeta = engine.index.getCitationMeta(e.target_id);
              return {
                source_id: e.source_id,
                target_id: e.target_id,
                relation: e.relation,
                weight: e.weight,
                source_role: src.author_role,
                target_role: targetMeta?.author_role ?? src.author_role,
              };
            });
          const candidate: PlasticEdge = {
            source_id: sourceId,
            target_id: targetId,
            relation,
            weight: bounded,
            source_role: src.author_role,
            target_role: dst.author_role,
          };
          const guarded = enforcePlasticityGuardrails([...existingEdges, candidate]);
          const keepCandidate = guarded.kept.find((e) => e.source_id === sourceId && e.target_id === targetId && e.relation === relation);
          if (keepCandidate) {
            engine.index.upsertSynapse(sourceId, targetId, relation, keepCandidate.weight);
            appendSyncMeta(engine.config, {
              type: "synapse",
              source_id: sourceId,
              target_id: targetId,
              relation,
              weight: keepCandidate.weight,
              at: new Date().toISOString(),
            }, engine.ledger);
          }
          const keptSet = new Set(guarded.kept.map((e) => `${e.source_id}\0${e.target_id}\0${e.relation}`));
          for (const ex of existingEdges) {
            if (!keptSet.has(`${ex.source_id}\0${ex.target_id}\0${ex.relation}`)) {
              engine.index.deleteSynapse(ex.source_id, ex.target_id, ex.relation);
              appendSyncMeta(engine.config, {
                type: "synapse_delete",
                source_id: ex.source_id,
                target_id: ex.target_id,
                relation: ex.relation,
                at: new Date().toISOString(),
              }, engine.ledger);
            }
          }
          applied = {
            source_id: sourceId,
            target_id: targetId,
            relation,
            weight: keepCandidate?.weight ?? bounded,
            kept: Boolean(keepCandidate),
          };
        }

        const updated = engine.index.updateProposalStatus(proposalId, "approved", note);
        engine.index.logAudit({
          timestamp: new Date().toISOString(),
          client_id: "owner-desktop-ipc",
          tier: "write",
          tool_or_resource: "ipc:proposal_approve",
          allowed: true,
          reason: note ?? "APPROVED",
          returned_ids: [proposalId],
        });
        return { jsonrpc: "2.0", id: req.id, result: { proposal: updated, applied } };
      }

      case "proposal_reject": {
        const proposalId = String(params.proposal_id ?? "");
        const reason = typeof params.reason === "string" ? params.reason : null;
        if (!/^prop_[0-9A-HJKMNP-TV-Z]{26}$/.test(proposalId)) {
          return { jsonrpc: "2.0", id: req.id, error: { code: -32602, message: "Invalid proposal_id" } };
        }
        const prop = engine.index.getProposal(proposalId);
        if (!prop) {
          return { jsonrpc: "2.0", id: req.id, error: { code: -32004, message: `Proposal not found: ${proposalId}` } };
        }
        if (prop.status !== "pending") {
          return { jsonrpc: "2.0", id: req.id, error: { code: -32009, message: `Proposal ${proposalId} is already ${prop.status}` } };
        }
        const updated = engine.index.updateProposalStatus(proposalId, "rejected", reason);
        engine.index.logAudit({
          timestamp: new Date().toISOString(),
          client_id: "owner-desktop-ipc",
          tier: "write",
          tool_or_resource: "ipc:proposal_reject",
          allowed: true,
          reason: reason ?? "REJECTED",
          returned_ids: [proposalId],
        });
        return { jsonrpc: "2.0", id: req.id, result: { proposal: updated } };
      }

      case "spine_snapshot": {
        const shelf = (params.shelf as ShelfFilter | undefined) ?? "kept";
        const limit = typeof params.limit === "number" ? params.limit : 100;
        const rawSnap = engine.index.getSpineSnapshot(limit, shelf);
        const snap = engine.index.getRedactNamesOnRead()
          ? {
              ...rawSnap,
              nodes: rawSnap.nodes.map((n) => ({
                ...n,
                title: redactProperNames(n.title),
                display_title: n.display_title ? redactProperNames(n.display_title) : n.display_title,
              })),
            }
          : rawSnap;
        return { jsonrpc: "2.0", id: req.id, result: snap };
      }

      case "ipc_graph_nodes_page": {
        const rawLimit = typeof params.limit === "number" && Number.isFinite(params.limit) ? params.limit : undefined;
        const rawOffset = typeof params.offset === "number" && Number.isFinite(params.offset) ? params.offset : undefined;
        const page = engine.index.getGraphNodesPage({
          limit: rawLimit,
          offset: rawOffset,
          shelf: (params.shelf as ShelfFilter | undefined) ?? "kept",
          scope: (params.scope as SearchScope | undefined) ?? "all",
          space_name: typeof params.space_name === "string" ? params.space_name : undefined,
        });
        const result = engine.index.getRedactNamesOnRead()
          ? {
              ...page,
              nodes: page.nodes.map((n) => ({
                ...n,
                title: typeof n.title === "string" ? redactProperNames(n.title) : n.title,
                display_title: typeof n.display_title === "string" ? redactProperNames(n.display_title) : n.display_title,
              })),
            }
          : page;
        return { jsonrpc: "2.0", id: req.id, result };
      }

      case "ipc_read_engram": {
        const engramId = String(params.engram_id ?? "").trim();
        if (!ENGRAM_ID_RE.test(engramId)) {
          return { jsonrpc: "2.0", id: req.id, error: { code: -32602, message: "Invalid engram_id" } };
        }
        const rawRow = engine.index.getPublicEngram(engramId);
        if (!rawRow) {
          return { jsonrpc: "2.0", id: req.id, error: { code: -32004, message: "Engram not found, private, or redacted" } };
        }
        const result = engine.index.getRedactNamesOnRead()
          ? {
              ...rawRow,
              title: typeof rawRow.title === "string" ? redactProperNames(rawRow.title) : rawRow.title,
              display_title: typeof rawRow.display_title === "string" ? redactProperNames(rawRow.display_title) : rawRow.display_title,
              content: typeof rawRow.content === "string" ? redactProperNames(rawRow.content) : rawRow.content,
            }
          : rawRow;
        return { jsonrpc: "2.0", id: req.id, result };
      }

      case "ipc_search": {
        const query = String(params.query ?? "").trim();
        if (!query) {
          return { jsonrpc: "2.0", id: req.id, error: { code: -32602, message: "query is required" } };
        }
        const redactNames = engine.index.getRedactNamesOnRead();
        const hits = engine.index
          .search({
            query,
            shelf: params.shelf as ShelfFilter | undefined,
            scope: params.scope as SearchScope | undefined,
            project_slug: typeof params.project_slug === "string" ? params.project_slug : undefined,
            limit: typeof params.limit === "number" && Number.isFinite(params.limit) ? params.limit : undefined,
            mode: params.mode === "full" ? "full" : "compact",
          })
          .map((h) =>
            redactNames
              ? {
                  ...h,
                  title: redactProperNames(h.title),
                  display_title: h.display_title ? redactProperNames(h.display_title) : h.display_title,
                  snippet: redactProperNames(h.snippet),
                  human_delta: h.human_delta ? redactProperNames(h.human_delta) : h.human_delta,
                }
              : h,
          );
        return { jsonrpc: "2.0", id: req.id, result: { hits, count: hits.length } };
      }

      case "toggle_reading_off": {
        if (typeof params.reading_off === "boolean") engine.index.setReadingOff(params.reading_off);
        if (typeof params.writing_off === "boolean") engine.index.setWritingOff(params.writing_off);
        return {
          jsonrpc: "2.0",
          id: req.id,
          result: {
            reading_off: engine.index.getReadingOff(),
            writing_off: engine.index.getWritingOff(),
          },
        };
      }

      case "subscribe_synapses": {
        const subscribed = hooks?.setSynapseStream ? hooks.setSynapseStream(true) : false;
        return { jsonrpc: "2.0", id: req.id, result: { subscribed } };
      }

      case "unsubscribe_synapses": {
        const subscribed = hooks?.setSynapseStream ? hooks.setSynapseStream(false) : false;
        return { jsonrpc: "2.0", id: req.id, result: { subscribed } };
      }

      case "focus_node":
      case "highlight_path":
      case "filter_author":
      case "filter_time_range":
      case "refresh_graph": {
        return {
          jsonrpc: "2.0",
          id: req.id,
          result: {
            ipc_version: "1.2.0",
            command: req.method,
            acknowledged: true,
            payload: params,
          },
        };
      }

      default:
        return { jsonrpc: "2.0", id: req.id, error: { code: -32601, message: `Unknown IPC method: ${req.method}` } };
    }
  } catch (err) {
    return {
      jsonrpc: "2.0",
      id: req.id,
      error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
    };
  }
}

export async function runStdioIpcServer(engine: CortexEngine): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  // Opt-in streaming only so synchronous single-read_line() callers never desync.
  let unsubscribe: (() => void) | null = null;
  const hooks: IpcHooks = {
    setSynapseStream(enabled: boolean): boolean {
      if (enabled && !unsubscribe) {
        unsubscribe = engine.policy.synapseBus.subscribe((ev) => {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "synapse_fired", params: ev }) + "\n");
        });
      } else if (!enabled && unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
      return unsubscribe !== null;
    },
  };
  console.error("astral-cortex: owner Desktop IPC listening on stdio (newline-delimited JSON-RPC 2.0, zero TCP ports)");
  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let resp: JsonRpcResponse;
      try {
        const req = JSON.parse(trimmed) as JsonRpcRequest;
        resp = handleIpcRequest(engine, req, hooks);
      } catch (err) {
        resp = {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: `Parse error: ${err instanceof Error ? err.message : String(err)}` },
        };
      }
      process.stdout.write(JSON.stringify(resp) + "\n");
    }
  } finally {
    hooks.setSynapseStream?.(false);
  }
}
