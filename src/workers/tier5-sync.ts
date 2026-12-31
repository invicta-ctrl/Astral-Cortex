import { withoutSecrets } from "../secrets.js";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CortexEngine } from "../engine.js";
import { createAtRestCipher } from "../ledger/crypto.js";
import { PartitionedLedger } from "../ledger/store.js";
import { makeProposalId } from "../ledger/ulid.js";
import { hashAnatomicalSlot } from "../math/slot-hash.js";
import { enforcePlasticityGuardrails, updateHebbianWeight, type PlasticEdge } from "../math/plasticity.js";
import type { AuthorRole, CortexConfig, FolioSection, Proposal, SearchScope, SynapseRelation } from "../types.js";
import { CitationVerifier } from "./tier1-checkers.js";
import { LedgerWriter } from "./tier4-writers.js";

export type SyncMetaRecord =
  | { type: "tags"; engram_id: string; tags: string[]; at: string }
  | { type: "synapse"; source_id: string; target_id: string; relation: SynapseRelation; weight: number; at: string }
  | { type: "synapse_delete"; source_id: string; target_id: string; relation: SynapseRelation; at: string };

export function syncMetaPath(homeDir: string): string {
  return join(homeDir, "sync-meta.ndjson");
}

export function appendSyncMeta(
  cfg: Pick<CortexConfig, "homeDir" | "ledgerDir" | "keyRef">,
  record: SyncMetaRecord,
  ledger?: PartitionedLedger,
): void {
  record = withoutSecrets(record);
  const lockOwner = ledger ?? new PartitionedLedger(cfg.ledgerDir, cfg.keyRef);
  const cipher = createAtRestCipher(cfg.keyRef);
  const target = syncMetaPath(cfg.homeDir);
  lockOwner.withWriteLock(() => {
    mkdirSync(dirname(target), { recursive: true });
    appendFileSync(target, cipher.protect(JSON.stringify(record)) + "\n", "utf8");
  });
}

export function readSyncMeta(homeDir: string, keyRef: string | null): SyncMetaRecord[] {
  const filePath = syncMetaPath(homeDir);
  if (!existsSync(filePath)) return [];
  const cipher = createAtRestCipher(keyRef);
  const out: SyncMetaRecord[] = [];
  for (const line of readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(cipher.unprotect(trimmed)) as SyncMetaRecord;
      if (parsed && (parsed.type === "tags" || parsed.type === "synapse" || parsed.type === "synapse_delete")) {
        out.push(parsed);
      }
    } catch {
      // Ignore malformed sidecar lines during deterministic rebuild
    }
  }
  return out;
}

export interface SynapseFiredEvent {
  event: "synapse_fired";
  ipc_version: "1.2.1";
  timestamp: string;
  operation: string;
  client_id: string;
  node_ids: string[];
  slots: Array<{ engram_id: string; region: string; slot_index: number }>;
}

export type SynapseListener = (ev: SynapseFiredEvent) => void;

/** Tier 5 Event Bus: broadcasts `synapse_fired` whenever MCP reads/writes touch Engrams. */
export class SynapseEventBus {
  private readonly listeners = new Set<SynapseListener>();
  private readonly recent: SynapseFiredEvent[] = [];

  subscribe(listener: SynapseListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(operation: string, clientId: string, nodeIds: string[]): SynapseFiredEvent | null {
    const uniqueIds = [...new Set(nodeIds.filter((id) => id.startsWith("eng_")))];
    if (uniqueIds.length === 0) return null;

    const ev: SynapseFiredEvent = {
      event: "synapse_fired",
      ipc_version: "1.2.1",
      timestamp: new Date().toISOString(),
      operation,
      client_id: clientId,
      node_ids: uniqueIds,
      slots: uniqueIds.map((id) => {
        const s = hashAnatomicalSlot(id);
        return { engram_id: s.engram_id, region: s.region, slot_index: s.slot_index };
      }),
    };
    this.recent.push(ev);
    if (this.recent.length > 200) this.recent.shift();
    for (const fn of this.listeners) {
      try {
        fn(ev);
      } catch {
        // Never allow a listener error to disrupt MCP/IPC execution
      }
    }
    return ev;
  }

  getRecent(): SynapseFiredEvent[] {
    return [...this.recent];
  }
}

export interface SyncBriefResponse {
  schema_version: "1.2.1";
  generated_at: string;
  pending_llm: Array<{ proposal_id: string; action: string; created_at: string }>;
  orphans: Array<{ engram_id: string; title: string; author_role: string; created_at: string; project_slug: string | null }>;
  stale_folios: Array<{ folio_id: string; title: string; project_slug: string | null; updated_at: string }>;
  recent_self: Array<{ engram_id: string; title: string; created_at: string; project_slug: string | null; tags: string[] }>;
  recent_ai_ops?: Array<{ engram_id: string; title: string; author_role: AuthorRole; created_at: string; project_slug: string | null; tags: string[] }>;
}

/** Powers `cortex_sync_brief`: compact delta manifest for single-call frontier/local brain sync. */
export function buildSyncBrief(
  engine: CortexEngine,
  options?: { limit?: number; scope?: SearchScope },
): SyncBriefResponse {
  const limit = Math.min(Math.max(1, options?.limit ?? 25), 100);
  const scope = options?.scope;
  const pendingProps = engine.index.listProposals("pending").slice(0, limit).map((p) => ({
    proposal_id: p.proposal_id,
    action: p.action,
    created_at: p.created_at,
  }));
  const orphans = engine.index.listOrphanEngrams(limit);
  const staleFolios = engine.index
    .listFolios()
    .filter((f) => f.status === "stale")
    .slice(0, limit)
    .map((f) => ({
      folio_id: f.folio_id,
      title: f.title,
      project_slug: f.project_slug,
      updated_at: f.updated_at,
    }));
  const recentSelf = engine.index.listRecentSelfEngrams(limit);
  const includeAiOps = scope === "ai-ops" || scope === "all";

  return {
    schema_version: "1.2.1",
    generated_at: new Date().toISOString(),
    pending_llm: pendingProps,
    orphans,
    stale_folios: staleFolios,
    recent_self: recentSelf,
    ...(includeAiOps ? { recent_ai_ops: engine.index.listRecentAiOpsEngrams(limit) } : {}),
  };
}

export interface ApplySyncInput {
  tags?: Array<{ engram_id: string; tags: string[] }>;
  links?: Array<{ source_id: string; target_id: string; relation: SynapseRelation; weight?: number }>;
  ai_lessons?: Array<{
    category: "playbooks" | "research" | "postmortems" | "sessions";
    slug: string;
    title: string;
    content: string;
    project_slug?: string | null;
  }>;
  folio_proposals?: Array<{
    folio_id: string;
    title?: string;
    project_slug?: string | null;
    sections: FolioSection[];
  }>;
}

export interface ApplySyncResult {
  tags_updated: number;
  links_upserted: number;
  ai_lessons_saved: Array<{ engram_id: string; ai_brain_path: string | null }>;
  folio_proposals_staged: Proposal[];
  rejected_folio_proposals: Array<{ folio_id: string; errors: string[] }>;
  touched_node_ids: string[];
}

/**
 * Powers `cortex_apply_sync`:
 * - Commits tags & bounded Hebbian synapses in the index (never mutating human Engram text)
 * - Writes AI lessons strictly to `engrams_ai.ndjson` + `_astral/ai-brain/` (dual-layer airgap)
 * - Stages Human Folio updates strictly as citation-verified HITL Proposals (never mutating `05-Folio/` directly)
 */
export function applySyncBatch(
  engine: CortexEngine,
  clientId: string,
  input: ApplySyncInput,
): ApplySyncResult {
  const touched = new Set<string>();
  let tagsUpdated = 0;
  let linksUpserted = 0;
  const aiLessonsSaved: Array<{ engram_id: string; ai_brain_path: string | null }> = [];
  const folioProposalsStaged: Proposal[] = [];
  const rejectedFolioProposals: Array<{ folio_id: string; errors: string[] }> = [];

  for (const item of input.tags ?? []) {
    const row = engine.index.getPublicEngram(item.engram_id);
    if (!row) continue;
    const before = new Set<string>(JSON.parse(String(row.tags_json ?? "[]")) as string[]);
    const added = [...new Set(withoutSecrets(item.tags).map((t) => t.trim().toLowerCase()).filter(Boolean))].filter((t) => !before.has(t));
    if (added.length === 0) continue;
    engine.index.mergeEngramTags(item.engram_id, added);
    appendSyncMeta(engine.config, { type: "tags", engram_id: item.engram_id, tags: added, at: new Date().toISOString() }, engine.ledger);
    tagsUpdated++;
    touched.add(item.engram_id);
  }

  for (const link of input.links ?? []) {
    const src = engine.index.getCitationMeta(link.source_id);
    const dst = engine.index.getCitationMeta(link.target_id);
    if (!src || !dst || src.private || dst.private || src.redacted || dst.redacted) continue;

    // MCP AI clients may not forge authored links or bypass K_max/w_max/w_min guardrails.
    const relation: SynapseRelation = link.relation === "authored" ? "inferred" : link.relation;
    const rawWeight = link.weight ?? 0.5;
    const boundedWeight = updateHebbianWeight(rawWeight, {
      dt: 0,
      reward: 0.5,
      sourceRole: src.author_role,
      targetRole: dst.author_role,
      relation,
    });

    const existingEdges: PlasticEdge[] = engine.index
      .getWrittenNeighbors(link.source_id)
      .filter((e) => e.source_id === link.source_id && !(e.target_id === link.target_id && e.relation === relation))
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
      source_id: link.source_id,
      target_id: link.target_id,
      relation,
      weight: boundedWeight,
      source_role: src.author_role,
      target_role: dst.author_role,
    };

    const guarded = enforcePlasticityGuardrails([...existingEdges, candidate]);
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

    const keptCandidate = guarded.kept.find(
      (e) => e.source_id === link.source_id && e.target_id === link.target_id && e.relation === relation,
    );
    if (!keptCandidate) continue;

    engine.index.upsertSynapse(link.source_id, link.target_id, relation, keptCandidate.weight);
    appendSyncMeta(engine.config, {
      type: "synapse",
      source_id: link.source_id,
      target_id: link.target_id,
      relation,
      weight: keptCandidate.weight,
      at: new Date().toISOString(),
    }, engine.ledger);
    linksUpserted++;
    touched.add(link.source_id);
    touched.add(link.target_id);
  }

  const writer = engine.config.vaultDir ? new LedgerWriter(engine.config.vaultDir) : null;
  for (const lesson of input.ai_lessons ?? []) {
    const aiEng = engine.append({
      author_role: "ai",
      shelf: "kept",
      source_platform: "local",
      source_app: clientId,
      title: lesson.title,
      content: lesson.content,
      project_slug: lesson.project_slug ?? null,
      tags: ["ai-brain", lesson.category],
    });
    let aiBrainPath: string | null = null;
    if (writer) {
      aiBrainPath = writer.writeAiBrainLesson(
        lesson.category,
        lesson.slug,
        `---\nengram_id: ${aiEng.engram_id}\ncategory: ${lesson.category}\nauthor_role: ai\n---\n\n# ${lesson.title}\n\n${aiEng.content ?? ""}\n`,
      );
    }
    aiLessonsSaved.push({ engram_id: aiEng.engram_id, ai_brain_path: aiBrainPath });
    touched.add(aiEng.engram_id);
  }

  const verifier = new CitationVerifier();
  for (const fp of input.folio_proposals ?? []) {
    const check = verifier.verify(fp.sections, (id) => engine.index.getCitationMeta(id));
    if (!check.valid) {
      rejectedFolioProposals.push({ folio_id: fp.folio_id, errors: check.errors });
      continue;
    }
    const prop: Proposal = {
      proposal_id: makeProposalId(),
      client_id: clientId,
      action: "update_folio",
      status: "pending",
      created_at: new Date().toISOString(),
      payload: {
        folio_id: fp.folio_id,
        title: fp.title,
        project_slug: fp.project_slug ?? null,
        sections: fp.sections,
      },
    };
    engine.index.saveProposal(prop);
    folioProposalsStaged.push(prop);
  }

  return {
    tags_updated: tagsUpdated,
    links_upserted: linksUpserted,
    ai_lessons_saved: aiLessonsSaved,
    folio_proposals_staged: folioProposalsStaged,
    rejected_folio_proposals: rejectedFolioProposals,
    touched_node_ids: [...touched],
  };
}
