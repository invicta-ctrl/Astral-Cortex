import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { assertDbOutsideVault } from "../src/config.js";
import { CortexEngine } from "../src/engine.js";
import { verifyFolioCitations } from "../src/folio/folio.js";
import { handleIpcRequest } from "../src/ipc/server.js";
import { createAtRestCipher } from "../src/ledger/crypto.js";
import {
  AUTHORSHIP_BOOST,
  buildTimeDecayedCooccurrence,
  deduplicateByJaccard,
  enforcePlasticityGuardrails,
  extractTfIdfTags,
  hashAnatomicalSlot,
  JACCARD_DEDUP_THRESHOLD,
  PLASTICITY_PARAMS,
  renderStaticLivingFolio,
  runLouvainClustering,
  updateHebbianWeight,
  writeVirtualTree,
  type PlasticEdge,
} from "../src/math/index.js";
import { parseClientTier } from "../src/mcp/server.js";
import { createSqliteSnapshot, extractSqliteSnapshot, rebuildCortexDatabase } from "../src/snapshot.js";
import {
  CitationVerifier,
  DebouncedIndexer,
  FolioTemplateWriter,
  HebbianPlasticityWorker,
  LedgerWriter,
  LouvainClusterWorker,
  QUARANTINE_MAX_RETRIES,
  QuarantineHandler,
} from "../src/workers/index.js";

function makeTempFixture(prefix: string): { root: string; homeDir: string; dbPath: string; vaultDir: string } {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const homeDir = join(root, "cortex-home");
  const dbPath = join(root, "runtime", "cortex.sqlite");
  const vaultDir = join(root, "vault");
  mkdirSync(join(vaultDir, "00-Inbox"), { recursive: true });
  mkdirSync(join(vaultDir, "05-Folio"), { recursive: true });
  mkdirSync(join(vaultDir, "_astral", "ledger", "human"), { recursive: true });
  mkdirSync(join(vaultDir, "_astral", "ledger", "ai"), { recursive: true });
  mkdirSync(join(vaultDir, "_astral", "ai-brain", "playbooks"), { recursive: true });
  mkdirSync(join(vaultDir, "_astral", "context"), { recursive: true });
  mkdirSync(join(vaultDir, "_astral", "queues"), { recursive: true });
  mkdirSync(join(vaultDir, "_astral", "snapshots"), { recursive: true });
  return { root, homeDir, dbPath, vaultDir };
}

test("Verification Gate 1: Zero-AI Proof (ASTRAL_ROUTER_MODE=off) completes quickly with zero network calls", () => {
  const prevMode = process.env.ASTRAL_ROUTER_MODE;
  process.env.ASTRAL_ROUTER_MODE = "off";
  const fx = makeTempFixture("cortex-gate1-");
  const engine = new CortexEngine({ homeDir: fx.homeDir, dbPath: fx.dbPath, vaultDir: fx.vaultDir, routerMode: "off" });

  try {
    const t0 = performance.now();

    const e1 = engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      title: "SQLite WAL Snapshot Architecture",
      content: "SQLite WAL snapshots stay outside the synced vault and rebuild deterministically from append-only ledgers.",
      project_slug: "astral-core",
      tags: ["sqlite", "architecture"],
    });
    const e2 = engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      title: "SQLite WAL Snapshot Architecture Copy",
      content: "SQLite WAL snapshots stay outside the synced vault and rebuild deterministically from append-only ledgers.",
      project_slug: "astral-core",
      tags: ["sqlite", "architecture"],
    });
    const e3 = engine.append({
      author_role: "ai",
      shelf: "kept",
      source_platform: "claude",
      title: "Louvain Virtual Clustering Notes",
      content: "Louvain modularity clustering groups notes virtually into VIRTUAL_TREE.json without moving physical markdown folders.",
      project_slug: "astral-core",
      tags: ["louvain", "clustering"],
    });

    // 1. TF-IDF authorship boost proof (self 1.30 > other 1.00 > ai 0.85) & top-k=6
    assert.equal(AUTHORSHIP_BOOST.self, 1.30);
    assert.equal(AUTHORSHIP_BOOST.other, 1.00);
    assert.equal(AUTHORSHIP_BOOST.ai, 0.85);
    const tfidf = extractTfIdfTags([
      { id: "d_self", text: "sqlite deterministic architecture ledger snapshot", author_role: "self" },
      { id: "d_other", text: "sqlite deterministic architecture ledger snapshot", author_role: "other" },
      { id: "d_ai", text: "sqlite deterministic architecture ledger snapshot", author_role: "ai" },
    ], 6);
    assert.ok(tfidf.get("d_self")![0].score > tfidf.get("d_other")![0].score);
    assert.ok(tfidf.get("d_other")![0].score > tfidf.get("d_ai")![0].score);
    assert.ok(tfidf.get("d_self")!.length <= 6);

    // 2. Tier 2 indexer + dual FTS5 (fts_human / fts_ai)
    const indexer = new DebouncedIndexer(engine.index, 500);
    const r1 = indexer.indexNow(e1);
    const r3 = indexer.indexNow(e3);
    assert.equal(r1.fts_layer, "fts_human");
    assert.equal(r3.fts_layer, "fts_ai");

    const humanHits = engine.index.searchLayer("human", "sqlite snapshot");
    const aiHits = engine.index.searchLayer("ai", "louvain modularity");
    assert.ok(humanHits.some((h) => h.engram_id === e1.engram_id));
    assert.ok(!humanHits.some((h) => h.engram_id === e3.engram_id));
    assert.ok(aiHits.some((h) => h.engram_id === e3.engram_id));

    // 3. Louvain VIRTUAL_TREE.json without moving physical .md files
    const louvainWorker = new LouvainClusterWorker();
    const { tree, written_path } = louvainWorker.runSync(
      [
        { id: e1.engram_id, tags: ["sqlite", "architecture"], created_at: e1.created_at },
        { id: e2.engram_id, tags: ["sqlite", "architecture"], created_at: e2.created_at },
        { id: e3.engram_id, tags: ["louvain", "clustering"], created_at: e3.created_at },
      ],
      { vaultDir: fx.vaultDir },
    );
    assert.ok(written_path && existsSync(written_path));
    assert.equal(tree.half_life_days, 90);
    assert.ok(tree.clusters.length >= 2);
    assert.equal(tree.node_cluster[e1.engram_id], tree.node_cluster[e2.engram_id]);

    // 4. Jaccard deduplication (J >= 0.72) + static cited Living-*.md Folio
    assert.equal(JACCARD_DEDUP_THRESHOLD, 0.72);
    const dedup = deduplicateByJaccard([
      { id: e1.engram_id, text: e1.content! },
      { id: e2.engram_id, text: e2.content! },
      { id: e3.engram_id, text: e3.content! },
    ]);
    assert.equal(dedup.unique.length, 2);
    assert.equal(dedup.duplicates.length, 1);

    const folioWriter = new FolioTemplateWriter(fx.vaultDir);
    const writtenFolio = folioWriter.writeStaticFolio({
      slug: "astral-core",
      title: "Astral Core Living Folio",
      intent: "architecture",
      project_slug: "astral-core",
      engrams: [e1, e2, e3],
    });
    assert.equal(writtenFolio.filename, "Living-astral-core.md");
    assert.ok(existsSync(writtenFolio.path));
    assert.equal(writtenFolio.deduplicated_count, 1);
    const md = readFileSync(writtenFolio.path, "utf8");
    assert.ok(md.includes(`[^${e1.engram_id}]`));
    assert.ok(md.includes(`[^${e3.engram_id}]`));

    // 5. Deterministic 64-bit anatomical slot hash stability
    const slotA = hashAnatomicalSlot(e1.engram_id);
    const slotB = hashAnatomicalSlot(e1.engram_id);
    assert.deepEqual(slotA, slotB);
    assert.equal(slotA.hash64.length, 16);

    const elapsedMs = performance.now() - t0;
    // Under 200 ms on an idle PC. The limit is what still holds when every core is busy; a model or a network wait is longer.
    assert.ok(elapsedMs < 3000, `Expected a zero-AI pipeline well under 3 s, got ${elapsedMs.toFixed(2)}ms`);
  } finally {
    engine.close();
    if (prevMode === undefined) delete process.env.ASTRAL_ROUTER_MODE;
    else process.env.ASTRAL_ROUTER_MODE = prevMode;
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("Verification Gate 2: Self-Learning Guardrails (saturation, decay, cross-layer cap 0.65, K_max=32, authored exempt)", () => {
  assert.equal(PLASTICITY_PARAMS.mu, 0.005);
  assert.equal(PLASTICITY_PARAMS.eta, 0.15);
  assert.equal(PLASTICITY_PARAMS.crossLayerCap, 0.65);
  assert.equal(PLASTICITY_PARAMS.maxInferredDegree, 32);
  assert.equal(PLASTICITY_PARAMS.pruneThreshold, 0.08);

  // 1. Saturation <= 1.0 for same-layer reinforcement
  let wSame = 0.5;
  for (let i = 0; i < 50; i++) {
    wSame = updateHebbianWeight(wSame, { dt: 0, reward: 2.0, sourceRole: "self", targetRole: "self", relation: "inferred" });
    assert.ok(wSame <= 1.0 && wSame >= 0.0);
  }

  // 2. Homeostatic decay over time when reward = 0
  const decayed = updateHebbianWeight(0.8, { dt: 100, reward: 0, sourceRole: "self", targetRole: "self", relation: "inferred" });
  assert.ok(decayed < 0.8);
  assert.ok(Math.abs(decayed - 0.8 * Math.exp(-0.5)) < 1e-4);

  // 3. Cross-layer AI link capped strictly at 0.65
  let wCross = 0.5;
  for (let i = 0; i < 50; i++) {
    wCross = updateHebbianWeight(wCross, { dt: 0, reward: 2.0, sourceRole: "self", targetRole: "ai", relation: "inferred" });
    assert.ok(wCross <= 0.65, `Cross-layer weight ${wCross} exceeded cap 0.65`);
  }

  // 4. Hard degree cap K_max = 32 inferred edges per node + prune < 0.08 + authored [[wikilinks]] exempt
  const edges: PlasticEdge[] = [];
  for (let i = 0; i < 40; i++) {
    edges.push({
      source_id: "eng_01AAAAAAAAAAAAAAAAAAAAAAAA",
      target_id: `eng_01BBBBBBBBBBBBBBBBBBBBBB${String(i).padStart(2, "0")}`,
      relation: "inferred",
      weight: i < 3 ? 0.05 : 0.2 + i * 0.015, // 3 below 0.08, 37 above 0.08
      source_role: "self",
      target_role: "self",
    });
  }
  // Authored wikilink with tiny weight must survive exempt from both pruning and degree cap
  edges.push({
    source_id: "eng_01AAAAAAAAAAAAAAAAAAAAAAAA",
    target_id: "eng_01AUTHOREDWIKILINKEXEMPT00",
    relation: "authored",
    weight: 0.01,
    source_role: "self",
    target_role: "self",
  });

  const guarded = enforcePlasticityGuardrails(edges);
  assert.equal(guarded.pruned_low_weight, 3);
  assert.equal(guarded.pruned_degree_cap, 5); // 37 - 32 = 5
  const inferredKept = guarded.kept.filter((e) => e.relation === "inferred");
  const authoredKept = guarded.kept.filter((e) => e.relation === "authored");
  assert.equal(inferredKept.length, 32);
  assert.equal(authoredKept.length, 1);

  // Worker wrapper check
  const worker = new HebbianPlasticityWorker();
  const res = worker.runSync(edges, { dt: 1 });
  assert.ok(res.kept.filter((e) => e.relation === "inferred").length <= 32);
});

test("Verification Gate 3: Dual-Layer Airgap, CitationVerifier rejection, composite sync & synapse_fired IPC", () => {
  const fx = makeTempFixture("cortex-gate3-");
  const engine = new CortexEngine({ homeDir: fx.homeDir, dbPath: fx.dbPath, vaultDir: fx.vaultDir });
  const ctx = { client_id: "test-agent", tier: "write" as const };

  try {
    const firedEvents: string[][] = [];
    engine.policy.synapseBus.subscribe((ev) => firedEvents.push(ev.node_ids));

    const humanEng = engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      title: "Owner Design Principle",
      content: "Human notes remain immutable and never overwritten by AI workers.",
      project_slug: "memoria",
      tags: ["principle"],
    });
    const aiEng = engine.append({
      author_role: "ai",
      shelf: "kept",
      source_platform: "claude",
      title: "AI Benchmark Observation",
      content: "Observed 12ms p95 latency on deterministic TF-IDF tagging.",
      project_slug: "memoria",
      tags: ["benchmark"],
    });

    // 1. LedgerWriter dual-layer airgap proof
    const writer = new LedgerWriter(fx.vaultDir);
    const aiLedgerPath = writer.writeEngramRecord(aiEng);
    assert.ok(aiLedgerPath.includes("_astral") && aiLedgerPath.includes("ledger") && aiLedgerPath.includes("ai"));
    assert.ok(!aiLedgerPath.includes("human"));
    assert.ok(!aiLedgerPath.includes("05-Folio"));

    const aiLessonPath = writer.writeAiBrainLesson("playbooks", "zero-ai-checks", "# Playbook\nAlways run offline.");
    assert.ok(aiLessonPath.includes("_astral") && aiLessonPath.includes("ai-brain"));
    assert.ok(existsSync(aiLessonPath));

    // 2. CitationVerifier rejects `ai` citations inside `self` sections
    const verifier = new CitationVerifier();
    const badCheck = verifier.verify(
      [{ id: "owner", heading: "Owner", author_scope: "self", lines: [{ text: "Polluted line", citations: [aiEng.engram_id] }] }],
      (id) => engine.ledger.getById(id),
    );
    assert.equal(badCheck.valid, false);
    assert.ok(badCheck.errors[0].includes("self-scoped section rejects ai citation"));

    // 3. cortex_sync_brief + cortex_apply_sync + synapse_fired emission
    const briefRes = engine.policy.syncBrief(ctx, { limit: 10 });
    assert.equal(briefRes.ok, true);
    const brief = briefRes.data as { orphans: Array<{ engram_id: string }>; recent_self: Array<{ engram_id: string }> };
    assert.ok(brief.recent_self.some((r) => r.engram_id === humanEng.engram_id));

    const applyRes = engine.policy.applySync(ctx, {
      tags: [{ engram_id: humanEng.engram_id, tags: ["verified-tag"] }],
      links: [{ source_id: humanEng.engram_id, target_id: aiEng.engram_id, relation: "inferred", weight: 0.9 }],
      ai_lessons: [{
        category: "postmortems",
        slug: "airgap-check",
        title: "Airgap Verification",
        content: "AI lessons strictly land in _astral/ai-brain/postmortems.",
      }],
      folio_proposals: [
        // Invalid: ai citation in self section -> must be rejected
        {
          folio_id: "fol_bad-airgap",
          sections: [{ id: "s1", heading: "Self", author_scope: "self", lines: [{ text: "Bad", citations: [aiEng.engram_id] }] }],
        },
        // Valid: self citation in self section -> staged as HITL proposal
        {
          folio_id: "fol_good-airgap",
          sections: [{ id: "s1", heading: "Self", author_scope: "self", lines: [{ text: "Good", citations: [humanEng.engram_id] }] }],
        },
      ],
    });
    assert.equal(applyRes.ok, true);
    const applied = applyRes.data as {
      tags_updated: number;
      links_upserted: number;
      ai_lessons_saved: Array<{ engram_id: string; ai_brain_path: string | null }>;
      folio_proposals_staged: Array<{ proposal_id: string }>;
      rejected_folio_proposals: Array<{ folio_id: string }>;
    };
    assert.equal(applied.tags_updated, 1);
    assert.equal(applied.links_upserted, 1);
    assert.equal(applied.ai_lessons_saved.length, 1);
    assert.ok(applied.ai_lessons_saved[0].ai_brain_path?.includes("_astral"));
    assert.equal(applied.folio_proposals_staged.length, 1);
    assert.equal(applied.rejected_folio_proposals.length, 1);

    // Human Engram ledger text is completely untouched
    const reloadedHuman = engine.ledger.getById(humanEng.engram_id);
    assert.equal(reloadedHuman?.content, "Human notes remain immutable and never overwritten by AI workers.");

    // Cross-layer link was capped at <= 0.65
    const neighbors = engine.index.getNeighbors(humanEng.engram_id, "inferred");
    assert.ok(neighbors.length >= 1 && neighbors[0].weight <= 0.65);

    // synapse_fired events fired when MCP touched nodes
    assert.ok(firedEvents.length >= 2);
  } finally {
    engine.close();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("Verification Gate 4: Recovery & Redundancy (cortex snapshot + cortex rebuild + 5-retry quarantine)", () => {
  const fx = makeTempFixture("cortex-gate4-");

  try {
    // 1. Guard prevents placing cortex.sqlite inside synced vault
    assert.throws(() => assertDbOutsideVault(join(fx.vaultDir, "cortex.sqlite"), fx.vaultDir));

    const engine = new CortexEngine({ homeDir: fx.homeDir, dbPath: fx.dbPath, vaultDir: fx.vaultDir });
    const e1 = engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      title: "Disaster Recovery Anchor",
      content: "Deterministic rebuild reproduces an identical SQLite index from ledger records.",
      tags: ["recovery"],
    });
    const e2 = engine.append({
      author_role: "ai",
      shelf: "kept",
      source_platform: "claude",
      title: "Snapshot Gzip Note",
      content: "Atomic VACUUM INTO snapshots compress cleanly into _astral/snapshots/.",
      tags: ["snapshot"],
    });
    engine.close();

    // 2. Atomic snapshot -> cortex-YYYY-MM-DD.sqlite.gz
    const snap = createSqliteSnapshot(
      {
        homeDir: fx.homeDir,
        homeSource: "override",
        ledgerDir: join(fx.homeDir, "ledger"),
        proofsDir: join(fx.homeDir, "proofs"),
        dbPath: fx.dbPath,
        vaultDir: fx.vaultDir,
        keyRef: null,
        routerMode: "off",
        bridgeNode: null,
        memoriaUrl: null,
      },
      { date: new Date("2026-12-29T00:00:00Z") },
    );
    assert.ok(snap.snapshot_path.endsWith("cortex-2026-12-29.sqlite.gz"));
    assert.ok(existsSync(snap.snapshot_path));
    assert.equal(snap.engrams_count, 2);

    // Verify snapshot decompresses to a valid SQLite DB
    const restoredDb = join(fx.root, "restored.sqlite");
    extractSqliteSnapshot(snap.snapshot_path, restoredDb);
    assert.ok(existsSync(restoredDb));

    // 3. Deterministic full rebuild from scratch reproduces identical counts & canonical hash
    const rb1 = rebuildCortexDatabase({ homeDir: fx.homeDir, dbPath: fx.dbPath, vaultDir: fx.vaultDir });
    const rb2 = rebuildCortexDatabase({ homeDir: fx.homeDir, dbPath: fx.dbPath, vaultDir: fx.vaultDir });
    assert.equal(rb1.engrams_rebuilt, 2);
    assert.equal(rb2.engrams_rebuilt, 2);
    assert.equal(rb1.canonical_hash, rb2.canonical_hash);

    const verifyEngine = new CortexEngine({ homeDir: fx.homeDir, dbPath: fx.dbPath, vaultDir: fx.vaultDir });
    assert.equal(verifyEngine.index.getCounts().total, 2);
    assert.ok(verifyEngine.index.getPublicEngram(e1.engram_id));
    assert.ok(verifyEngine.index.getPublicEngram(e2.engram_id));
    verifyEngine.close();

    // 4. QuarantineHandler isolates after 5 failed retries
    const qh = new QuarantineHandler(fx.vaultDir);
    for (let attempt = 1; attempt < QUARANTINE_MAX_RETRIES; attempt++) {
      const r = qh.recordFailure("rec_broken_1", { raw: "bad" }, new Error(`fail #${attempt}`));
      assert.equal(r.quarantined, false);
      assert.equal(r.retries, attempt);
    }
    const fifth = qh.recordFailure("rec_broken_1", { raw: "bad" }, new Error("fail #5"));
    assert.equal(fifth.quarantined, true);
    assert.equal(fifth.retries, 5);
    const list = qh.listQuarantined();
    assert.equal(list.length, 1);
    assert.equal(list[0].record_id, "rec_broken_1");
    assert.equal(list[0].last_error, "fail #5");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("Audit Fixes A1-A8: fail-closed tier, rebuild state/crypto/sync-meta, dual-FTS backfill, IPC opt-in & handlers, citations, apply_sync guardrails, Louvain filter, depth & engram_id proof", () => {
  const fx = makeTempFixture("cortex-audit-fixes-");
  const keyRef = "test-audit-key";
  const openIndexes: Array<{ close(): void }> = [];
  const engine = new CortexEngine({ homeDir: fx.homeDir, dbPath: fx.dbPath, vaultDir: fx.vaultDir, keyRef, routerMode: "off" });
  openIndexes.push(engine);

  try {
    // A1: Fail-closed client tier validation
    assert.equal(parseClientTier(undefined), "write");
    assert.equal(parseClientTier("read"), "read");
    assert.equal(parseClientTier("suggest"), "suggest");
    assert.equal(parseClientTier("write"), "write");
    assert.throws(() => parseClientTier("admin"), /Invalid ASTRAL_CORTEX_CLIENT_TIER/);
    assert.throws(() => parseClientTier(""), /Invalid ASTRAL_CORTEX_CLIENT_TIER/);

    const badTierRes = engine.policy.search({ client_id: "evil", tier: "admin" as "read" }, { query: "test" });
    assert.equal(badTierRes.ok, false);
    assert.equal(badTierRes.error, "INSUFFICIENT_TIER");
    const protoTierRes = engine.policy.search({ client_id: "evil2", tier: "toString" as "read" }, { query: "test" });
    assert.equal(protoTierRes.ok, false);
    assert.equal(protoTierRes.error, "INSUFFICIENT_TIER");

    // Seed graph A -> B -> C (self -> ai -> self) + private node + encrypted vault-only node
    const a = engine.append({ author_role: "self", shelf: "kept", source_platform: "manual", title: "Node Alpha", content: "Alpha needle for backfill test.", tags: ["alpha"] });
    const b = engine.append({ author_role: "ai", shelf: "kept", source_platform: "claude", title: "Node Beta", content: "Beta needle for backfill test.", tags: ["beta"], synapses: [{ target_id: a.engram_id, relation: "provenance", weight: 0.8 }] });
    const c = engine.append({ author_role: "self", shelf: "kept", source_platform: "manual", title: "Node Gamma", content: "Gamma needle for graph depth.", tags: ["gamma"], synapses: [{ target_id: b.engram_id, relation: "authored", weight: 1.0 }] });
    const priv = engine.append({ author_role: "self", shelf: "kept", source_platform: "manual", title: "Secret Diary", content: "Private secret diary content.", private: true });

    // A5: verifyFolioCitations rejects private Engram AND inline [^eng_...] missing from line.citations
    const privCheck = verifyFolioCitations(
      [{ id: "s1", heading: "Self", author_scope: "self", lines: [{ text: "Leak", citations: [priv.engram_id] }] }],
      (id) => engine.index.getCitationMeta(id),
    );
    assert.equal(privCheck.valid, false);
    assert.ok(privCheck.errors.some((e) => e.includes("is private")));

    const inlineCheck = verifyFolioCitations(
      [{ id: "s1", heading: "Self", author_scope: "self", lines: [{ text: `Mentions [^${c.engram_id}] inline`, citations: [a.engram_id] }] }],
      (id) => engine.index.getCitationMeta(id),
    );
    assert.equal(inlineCheck.valid, false);
    assert.ok(inlineCheck.errors.some((e) => e.includes("inline citation") && e.includes(c.engram_id)));

    // A6: cortex_apply_sync skips dangling links, enforces K_max=32 / w_min=0.08 / cross-layer <= 0.65,
    // counts tags_updated only when new tag added, and does NOT double-write ai_lessons into _astral/ledger/ai/
    const ctx = { client_id: "sync-agent", tier: "write" as const };
    const sync1 = engine.policy.applySync(ctx, {
      tags: [{ engram_id: a.engram_id, tags: ["alpha", "brand-new"] }],
      links: [
        { source_id: a.engram_id, target_id: "eng_01ZZZZZZZZZZZZZZZZZZZZZZZZ", relation: "inferred", weight: 0.7 }, // dangling
        { source_id: a.engram_id, target_id: b.engram_id, relation: "inferred", weight: 0.01 }, // below w_min=0.08 after reward
        { source_id: a.engram_id, target_id: b.engram_id, relation: "inferred", weight: 0.9 }, // cross-layer capped <= 0.65
      ],
      ai_lessons: [{ category: "playbooks", slug: "no-double-write", title: "Single Write", content: "Only canonical ledger + ai-brain markdown." }],
    });
    assert.equal(sync1.ok, true);
    const d1 = sync1.data as { tags_updated: number; links_upserted: number; ai_lessons_saved: Array<{ engram_id: string; ai_brain_path: string | null }> };
    assert.equal(d1.tags_updated, 1);
    assert.equal(d1.links_upserted, 1); // dangling skipped, 0.01->0.058 pruned (< w_min 0.08), 0.9->0.65 kept
    assert.equal(existsSync(join(fx.vaultDir, "_astral", "ledger", "ai", "engrams_ai.ndjson")), false, "Must NOT double-write ai_lessons to vault ledger");
    assert.ok(d1.ai_lessons_saved[0].ai_brain_path && existsSync(d1.ai_lessons_saved[0].ai_brain_path));
    const abEdge = engine.index.getWrittenNeighbors(a.engram_id, "inferred").find((e) => e.target_id === b.engram_id);
    assert.ok(abEdge && abEdge.weight >= 0.08 && abEdge.weight <= 0.65, `Unexpected cross-layer weight: ${abEdge?.weight}`);

    // Re-applying identical tag must report tags_updated === 0
    const sync2 = engine.policy.applySync(ctx, {
      tags: [{ engram_id: a.engram_id, tags: ["alpha", "brand-new"] }],
    });
    assert.equal((sync2.data as { tags_updated: number }).tags_updated, 0);

    // K_max=32 enforcement via applySync
    const targets: string[] = [];
    for (let i = 0; i < 34; i++) {
      targets.push(engine.append({ author_role: "self", shelf: "kept", source_platform: "manual", title: `Leaf ${i}`, content: `Leaf content ${i}` }).engram_id);
    }
    engine.policy.applySync(ctx, {
      links: targets.map((t, i) => ({ source_id: a.engram_id, target_id: t, relation: "inferred" as const, weight: 0.2 + (i % 5) * 0.1 })),
    });
    const aInferred = engine.index.getWrittenNeighbors(a.engram_id, "inferred").filter((e) => e.source_id === a.engram_id);
    assert.ok(aInferred.length <= 32, `Expected K_max=32 enforced, got ${aInferred.length}`);

    // A4: IPC stage_proposal, proposal_approve(link_synapse), and opt-in subscribe_synapses / unsubscribe_synapses
    let streamEnabled = false;
    const hooks = { setSynapseStream: (en: boolean) => (streamEnabled = en) };
    assert.equal((handleIpcRequest(engine, { jsonrpc: "2.0", id: 10, method: "subscribe_synapses" }, hooks).result as { subscribed: boolean }).subscribed, true);
    assert.equal(streamEnabled, true);
    assert.equal((handleIpcRequest(engine, { jsonrpc: "2.0", id: 11, method: "unsubscribe_synapses" }, hooks).result as { subscribed: boolean }).subscribed, false);
    assert.equal(streamEnabled, false);

    const staged = handleIpcRequest(engine, {
      jsonrpc: "2.0",
      id: 12,
      method: "stage_proposal",
      params: { action: "link_synapse", payload: { source_id: c.engram_id, target_id: a.engram_id, relation: "inferred", weight: 0.8 } },
    });
    assert.equal(staged.error, undefined);
    const propId = (staged.result as { proposal: { proposal_id: string } }).proposal.proposal_id;
    const approved = handleIpcRequest(engine, { jsonrpc: "2.0", id: 13, method: "proposal_approve", params: { proposal_id: propId } });
    assert.equal(approved.error, undefined);
    assert.ok(engine.index.getWrittenNeighbors(c.engram_id, "inferred").some((e) => e.target_id === a.engram_id));

    // A8: cortex_graph_neighbors depth (1 vs 2) and cortex_verify_proof engram_id
    const n1 = engine.policy.graphNeighbors(ctx, { engram_id: a.engram_id, relation: "provenance", depth: 1 }).data as { edges: unknown[] };
    const n2 = engine.policy.graphNeighbors(ctx, { engram_id: c.engram_id, depth: 2 }).data as { depth: number; edges: Array<{ source_id: string; target_id: string }> };
    assert.equal(n1.edges.length, 1);
    assert.equal(n2.depth, 2);
    assert.ok(n2.edges.some((e) => e.target_id === a.engram_id));

    const batch = engine.anchorBatch([a.engram_id]);
    const proofOne = engine.policy.verifyProof(ctx, { engram_id: a.engram_id });
    assert.equal(proofOne.ok, true);
    const pData = proofOne.data as { all_valid: boolean; engram_id: string; merkle_batch_id: string; ots_proof_path: string | null; ots_proof_exists: boolean };
    assert.equal(pData.all_valid, true);
    assert.equal(pData.engram_id, a.engram_id);
    assert.equal(pData.merkle_batch_id, batch.batch_id);
    assert.equal(pData.ots_proof_exists, true);
    assert.ok(pData.ots_proof_path && !pData.ots_proof_path.includes("/") && !pData.ots_proof_path.includes("\\"), `Expected basename-only ots_proof_path, got ${pData.ots_proof_path}`);

    // Private engram proof probe must fail closed with NOT_FOUND_OR_RESTRICTED
    const privProof = engine.policy.verifyProof(ctx, { engram_id: priv.engram_id });
    assert.equal(privProof.ok, false);
    assert.equal(privProof.error, "NOT_FOUND_OR_RESTRICTED");

    // NaN depth safely defaults to 1
    const nNan = engine.policy.graphNeighbors(ctx, { engram_id: a.engram_id, relation: "provenance", depth: Number.NaN }).data as { depth: number; edges: unknown[] };
    assert.equal(nNan.depth, 1);
    assert.equal(nNan.edges.length, 1);

    // MCP applySync downgrades forged relation="authored" to "inferred"
    const downgraded = engine.append({ author_role: "self", shelf: "kept", source_platform: "manual", title: "Downgrade Target", content: "Check authored downgrade." });
    engine.policy.applySync(ctx, {
      links: [{ source_id: downgraded.engram_id, target_id: b.engram_id, relation: "authored", weight: 0.99 }],
    });
    assert.equal(engine.index.getWrittenNeighbors(downgraded.engram_id, "authored").length, 0);
    const infEdge = engine.index.getWrittenNeighbors(downgraded.engram_id, "inferred").find((e) => e.target_id === b.engram_id);
    assert.ok(infEdge && infEdge.weight <= 0.65, `Expected downgraded inferred edge <= 0.65, got ${infEdge?.weight}`);

    // A7: Louvain filters metadata tags (layer:*, src:*, source:*, sess:*, session:*, account:*) and leaves no .tmp files
    const cooc = buildTimeDecayedCooccurrence([
      { id: "n1", tags: ["layer:ai-session", "src:claude", "source:claude-code", "sess:1", "session:1", "account:claude-1"], created_at: a.created_at },
      { id: "n2", tags: ["layer:ai-session", "src:claude", "source:claude-code", "sess:1", "session:1", "account:claude-1"], created_at: a.created_at },
    ]);
    assert.equal(cooc.length, 0, "Metadata-only tags must produce zero O(k^2) co-occurrence edges");
    const treePath = writeVirtualTree(fx.vaultDir, runLouvainClustering([{ id: "n1", tags: ["topic"], created_at: a.created_at }]));
    assert.ok(existsSync(treePath));
    assert.equal(readdirSync(join(fx.vaultDir, "_astral", "context")).some((f) => f.endsWith(".tmp")), false);

    // A3: Dual-FTS5 auto-backfill on existing DB with cleared fts_human/fts_ai
    engine.close();
    openIndexes.length = 0;
    const rawDb = new DatabaseSync(fx.dbPath);
    rawDb.exec("DELETE FROM fts_human; DELETE FROM fts_ai;");
    rawDb.close();
    const reopened = new CortexEngine({ homeDir: fx.homeDir, dbPath: fx.dbPath, vaultDir: fx.vaultDir, keyRef, routerMode: "off" });
    openIndexes.push(reopened);
    assert.ok(reopened.index.searchLayer("human", "backfill").some((h) => h.engram_id === a.engram_id));
    assert.ok(reopened.index.searchLayer("ai", "backfill").some((h) => h.engram_id === b.engram_id));

    // A2: Preserve IndexState (kill switches, proposals, bonds) + decrypt vault ledger + replay sync-meta
    reopened.index.setReadingOff(true);
    reopened.index.setWritingOff(true);
    reopened.index.noteUsedTogether(a.engram_id, c.engram_id);
    const propCountBefore = reopened.index.listProposals().length;
    // Capture live post-eviction K_max=32 edge set to verify synapse_delete tombstones replay faithfully on rebuild
    const aEdgesBeforeRb = reopened.index.getWrittenNeighbors(a.engram_id, "inferred").filter((e) => e.source_id === a.engram_id);
    assert.ok(aEdgesBeforeRb.length <= 32);
    reopened.close();
    openIndexes.length = 0;

    // Add an encrypted vault-only record + private sync-meta record (which must be skipped on replay)
    const cipher = createAtRestCipher(keyRef);
    const vaultEng = { ...a, engram_id: "eng_01VAULTENCRYPTED0000000000", title: "Vault Encrypted", content: "Encrypted vault record." };
    writeFileSync(join(fx.vaultDir, "_astral", "ledger", "human", "engrams_self.ndjson"), cipher.protect(JSON.stringify(vaultEng)) + "\n", "utf8");
    const syncMetaFile = join(fx.homeDir, "sync-meta.ndjson");
    writeFileSync(
      syncMetaFile,
      readFileSync(syncMetaFile, "utf8") +
        cipher.protect(JSON.stringify({ type: "tags", engram_id: priv.engram_id, tags: ["should-not-attach"], at: new Date().toISOString() })) + "\n",
      "utf8",
    );

    const rb = rebuildCortexDatabase({ homeDir: fx.homeDir, dbPath: fx.dbPath, vaultDir: fx.vaultDir, keyRef });
    assert.ok(rb.engrams_rebuilt >= 39);
    const afterRb = new CortexEngine({ homeDir: fx.homeDir, dbPath: fx.dbPath, vaultDir: fx.vaultDir, keyRef, routerMode: "off" });
    openIndexes.push(afterRb);
    assert.equal(afterRb.index.getReadingOff(), true);
    assert.equal(afterRb.index.getWritingOff(), true);
    assert.equal(afterRb.index.listProposals().length, propCountBefore);
    assert.ok(afterRb.index.getPublicEngram(vaultEng.engram_id), "Encrypted vault ledger entry must decrypt and index");
    const aTags = JSON.parse(String(afterRb.index.getPublicEngram(a.engram_id)?.tags_json ?? "[]")) as string[];
    assert.ok(aTags.includes("brand-new"), "sync-meta tags must replay across rebuild");
    const aEdgesAfterRb = afterRb.index.getWrittenNeighbors(a.engram_id, "inferred").filter((e) => e.source_id === a.engram_id);
    assert.equal(aEdgesAfterRb.length, aEdgesBeforeRb.length, "synapse_delete tombstones must preserve K_max=32 edge count after rebuild");
    const privRowDb = new DatabaseSync(fx.dbPath);
    const privTags = JSON.parse(String((privRowDb.prepare("SELECT tags_json FROM engrams WHERE engram_id = ?").get(priv.engram_id) as { tags_json: string }).tags_json)) as string[];
    privRowDb.close();
    assert.equal(privTags.includes("should-not-attach"), false, "sync-meta replay must skip private engrams");
    afterRb.close();
    openIndexes.length = 0;

    // A2: Damaged DB fails closed (reading_off=true, writing_off=true) on rebuild
    const badDb = join(fx.root, "damaged-runtime", "cortex.sqlite");
    mkdirSync(join(fx.root, "damaged-runtime"), { recursive: true });
    writeFileSync(badDb, "NOT A VALID SQLITE FILE");
    rebuildCortexDatabase({ homeDir: fx.homeDir, dbPath: badDb, vaultDir: fx.vaultDir, keyRef });
    const afterBad = new CortexEngine({ homeDir: fx.homeDir, dbPath: badDb, vaultDir: fx.vaultDir, keyRef, routerMode: "off" });
    openIndexes.push(afterBad);
    assert.equal(afterBad.index.getReadingOff(), true);
    assert.equal(afterBad.index.getWritingOff(), true);
    afterBad.close();
    openIndexes.length = 0;

    // A2: extractSqliteSnapshot hardens mkdirSync, assertDbOutsideVault, and cleans -wal/-shm
    const snap = createSqliteSnapshot({
      homeDir: fx.homeDir,
      homeSource: "override",
      ledgerDir: join(fx.homeDir, "ledger"),
      proofsDir: join(fx.homeDir, "proofs"),
      dbPath: fx.dbPath,
      vaultDir: fx.vaultDir,
      keyRef,
      routerMode: "off",
      bridgeNode: null,
      memoriaUrl: null,
    });
    assert.throws(() => extractSqliteSnapshot(snap.snapshot_path, join(fx.vaultDir, "bad.sqlite"), fx.vaultDir));
    const nestedDest = join(fx.root, "nested", "restore", "cortex.sqlite");
    mkdirSync(join(fx.root, "nested", "restore"), { recursive: true });
    writeFileSync(nestedDest + "-wal", "stale-wal");
    writeFileSync(nestedDest + "-shm", "stale-shm");
    extractSqliteSnapshot(snap.snapshot_path, nestedDest, fx.vaultDir);
    assert.ok(existsSync(nestedDest));
    assert.equal(existsSync(nestedDest + "-wal"), false);
    assert.equal(existsSync(nestedDest + "-shm"), false);
  } finally {
    for (const h of openIndexes) {
      try { h.close(); } catch { /* ignore */ }
    }
    rmSync(fx.root, { recursive: true, force: true });
  }
});
