import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assignBrainPlacement,
  BRAIN_LOBES,
  BRAIN_REGIONS_20,
  bucketOpenLoops,
  classifyOpenLoopBucket,
  computeMurrayWeight,
  computeTractId,
  routeSensoryNerve,
} from "../src/brain-meta/index.js";
import { CortexEngine } from "../src/engine.js";
import { verifyFolioCitations } from "../src/folio/folio.js";
import { AntigravityAdapter, ClaudeCodeAdapter, isSystemEventEnvelope, runIngestWatch, sweepImportDropFolders } from "../src/ingest/adapters/index.js";
import { backfillProvenance, classifyProvenance, tagSyntheticEngrams } from "../src/ingest/provenance.js";
import { handleIpcRequest } from "../src/ipc/server.js";
import { PARTITION_FILES } from "../src/ledger/store.js";
import { redactProperNames, resolveClientTier } from "../src/mcp/policy.js";
import { readSyncMeta } from "../src/workers/tier5-sync.js";

function makeTempEnv(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const homeDir = join(root, "home");
  const vaultDir = join(root, "vault");
  const dbPath = join(root, "runtime", "cortex.sqlite");
  mkdirSync(vaultDir, { recursive: true });
  return { root, homeDir, vaultDir, dbPath };
}

test("Finding 1: Personal vs. AI-ops separation, scope filtering, sync brief, skip-ingest guard, and tag-synthetic", async () => {
  const env = makeTempEnv("cortex-finding1-");
  const engine = new CortexEngine({ homeDir: env.homeDir, dbPath: env.dbPath, vaultDir: env.vaultDir, routerMode: "off" });

  try {
    const genuine = engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      title: "Genuine Personal Note",
      content: "My architecture decision about quantum-safe ledger verification and personal focus.",
      project_slug: "core",
      tags: ["decision"],
    });
    const sessionSelf = engine.append({
      author_role: "self",
      shelf: "saved",
      source_platform: "claude",
      source_app: "claude-code",
      title: "Session Turn",
      content: "Please check quantum-safe ledger details in the test file.",
      tags: ["layer:ai-session"],
    });
    const toolTurn = engine.append({
      author_role: "other",
      shelf: "saved",
      source_platform: "claude",
      source_app: "claude-code",
      title: "Tool Call",
      content: "[Tool: bash npm test]",
      tags: ["layer:tool"],
    });
    const subagentTurn = engine.append({
      author_role: "ai",
      shelf: "saved",
      source_platform: "claude",
      source_app: "claude-code",
      title: "Subagent Brief",
      content: "Subagent checking quantum-safe ledger invariants.",
      tags: ["layer:subagent"],
    });
    const sysEventTurn = engine.append({
      author_role: "other",
      shelf: "saved",
      source_platform: "claude",
      source_app: "claude-code",
      title: "System Notification",
      content: "<task-notification>background task finished</task-notification>",
      tags: ["layer:system-event"],
    });
    const routerSmoke = engine.append({
      author_role: "self",
      shelf: "saved",
      source_platform: "router",
      source_app: "astral-router",
      source_conversation_id: "router_smoke_001",
      title: "Smoke Test",
      content: "How do I repair zorbflux gaskets on a Tuesday?",
      tags: ["source:astral-router"],
    });
    const pastedSelf = engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      title: "Pasted AI Draft",
      content: "Some pasted draft content.",
      tags: ["origin:ai-drafted-pasted"],
    });
    const sysReadme = engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      title: "Folder Readme",
      content: "---\nindex: false\n---\nSystem readme content.",
      tags: ["system:readme"],
    });

    // listRecentSelfEngrams must ONLY return the genuine human record
    const recentSelf = engine.index.listRecentSelfEngrams(20);
    const selfIds = recentSelf.map((r) => r.engram_id);
    assert.deepEqual(selfIds, [genuine.engram_id]);
    assert.ok(!selfIds.includes(sessionSelf.engram_id));
    assert.ok(!selfIds.includes(routerSmoke.engram_id));
    assert.ok(!selfIds.includes(pastedSelf.engram_id));
    assert.ok(!selfIds.includes(sysReadme.engram_id));

    // listRecentAiOpsEngrams returns AI-ops rows, excluding genuine note
    const recentAiOps = engine.index.listRecentAiOpsEngrams(20);
    const aiOpsIds = new Set(recentAiOps.map((r) => r.engram_id));
    assert.ok(aiOpsIds.has(sessionSelf.engram_id));
    assert.ok(aiOpsIds.has(toolTurn.engram_id));
    assert.ok(aiOpsIds.has(subagentTurn.engram_id));
    assert.ok(aiOpsIds.has(sysEventTurn.engram_id));
    assert.ok(aiOpsIds.has(routerSmoke.engram_id));
    assert.ok(!aiOpsIds.has(genuine.engram_id));

    // Search scope: personal / ai-ops / all
    const personalHits = engine.index.search({ query: "quantum-safe ledger", scope: "personal" });
    assert.deepEqual(personalHits.map((h) => h.engram_id), [genuine.engram_id]);

    const aiOpsHits = engine.index.search({ query: "quantum-safe ledger", scope: "ai-ops" });
    const aiOpsHitIds = new Set(aiOpsHits.map((h) => h.engram_id));
    assert.ok(aiOpsHitIds.has(sessionSelf.engram_id));
    assert.ok(aiOpsHitIds.has(subagentTurn.engram_id));
    assert.ok(!aiOpsHitIds.has(genuine.engram_id));

    const allHits = engine.index.search({ query: "quantum-safe ledger", scope: "all" });
    assert.ok(allHits.length >= 2);

    // syncBrief: recent_self always clean; recent_ai_ops additive only for ai-ops or all
    const ctx = { client_id: "test-client", tier: "read" as const };
    const defaultBrief = engine.policy.syncBrief(ctx, { limit: 10 }).data as {
      recent_self: Array<{ engram_id: string }>;
      recent_ai_ops?: Array<{ engram_id: string }>;
    };
    assert.deepEqual(defaultBrief.recent_self.map((r) => r.engram_id), [genuine.engram_id]);
    assert.equal(defaultBrief.recent_ai_ops, undefined);

    const allBrief = engine.policy.syncBrief(ctx, { limit: 10, scope: "all" }).data as {
      recent_self: Array<{ engram_id: string }>;
      recent_ai_ops?: Array<{ engram_id: string }>;
    };
    assert.deepEqual(allBrief.recent_self.map((r) => r.engram_id), [genuine.engram_id]);
    assert.ok(allBrief.recent_ai_ops && allBrief.recent_ai_ops.length >= 4);

    // tag-synthetic --dry-run (0 writes) vs --apply (SQLite + sync-meta only, NDJSON untouched)
    const selfLedgerPath = join(engine.config.ledgerDir, PARTITION_FILES.self);
    const ledgerBytesBefore = readFileSync(selfLedgerPath);

    const dry = tagSyntheticEngrams(engine, { apply: false });
    assert.equal(dry.mode, "dry-run");
    assert.equal(dry.matched, 1);
    assert.equal(dry.updated, 0);
    assert.deepEqual(dry.sample_ids, [routerSmoke.engram_id]);
    assert.equal(existsSync(join(env.homeDir, "sync-meta.ndjson")), false);

    const applied = tagSyntheticEngrams(engine, { apply: true });
    assert.equal(applied.mode, "apply");
    assert.equal(applied.matched, 1);
    assert.equal(applied.updated, 1);

    const smokeTags = JSON.parse(String(engine.index.getPublicEngram(routerSmoke.engram_id)?.tags_json ?? "[]")) as string[];
    assert.ok(smokeTags.includes("synthetic:test"));
    assert.ok(smokeTags.includes("layer:ai-ops"));

    const syncMeta = readSyncMeta(env.homeDir, null);
    assert.equal(syncMeta.length, 1);
    assert.equal(syncMeta[0].type, "tags");
    assert.deepEqual(syncMeta[0].tags, ["synthetic:test", "layer:ai-ops"]);

    // NDJSON ledger bytes are completely untouched and chains remain 100% valid
    assert.deepEqual(readFileSync(selfLedgerPath), ledgerBytesBefore);
    assert.equal(engine.verifyChains().every((r) => r.valid), true);

    // Re-running --apply is idempotent (updated = 0)
    assert.equal(tagSyntheticEngrams(engine, { apply: true }).updated, 0);

    // ASTRAL_CORTEX_SKIP_INGEST=1 guards ingest entry points cleanly
    const prevSkip = process.env.ASTRAL_CORTEX_SKIP_INGEST;
    process.env.ASTRAL_CORTEX_SKIP_INGEST = "1";
    try {
      const skippedSess = engine.ingestSession({
        session_id: "skip-test",
        source_app: "claude-code",
        turns: [{ turn_index: 0, author_role: "self", content: "Should not ingest", occurred_at: new Date().toISOString() }],
      });
      assert.equal(skippedSess.skipped, true);
      assert.equal(skippedSess.ingested_ids.length, 0);

      const skippedWatch = runIngestWatch(engine, { stateDir: join(env.root, "state") });
      assert.equal(skippedWatch.skipped, true);

      const skippedDrop = await sweepImportDropFolders(engine, { stateDir: join(env.root, "state"), dropFolders: [env.root] });
      assert.equal(skippedDrop.skipped, true);
    } finally {
      if (prevSkip === undefined) delete process.env.ASTRAL_CORTEX_SKIP_INGEST;
      else process.env.ASTRAL_CORTEX_SKIP_INGEST = prevSkip;
    }
  } finally {
    engine.close();
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("Finding 2: All 5 epistemic provenance cases, >500w boost retention, lineage collapse, human_delta FTS, and Folio block", () => {
  const env = makeTempEnv("cortex-finding2-");
  const engine = new CortexEngine({ homeDir: env.homeDir, dbPath: env.dbPath, vaultDir: env.vaultDir, routerMode: "off" });

  try {
    // 1. Genuine >500-word human essay (no paste tags, no formal mission headers) -> origin:own with 1.3x boost
    const longProse = Array.from(
      { length: 520 },
      (_, i) => `reflection${i}`,
    ).join(" ") + " bespokeoriginkeyword";
    const ownLong = engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      created_at: "2026-10-01T10:00:00Z",
      title: "Long Human Essay",
      content: longProse,
    });
    assert.equal(ownLong.pasted_mixed, true, "Ledger marks >500 words as pasted_mixed");

    // 2. Short canonical human prompt + later reused copy -> origin:own & origin:own-reused
    const ownOrig = engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      created_at: "2026-10-02T10:00:00Z",
      title: "Reusable Design Prompt",
      content: "Build a crisp local-first sqlite search engine with deterministic provenance verification and zero network calls.",
    });
    const ownReused = engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      created_at: "2026-10-03T10:00:00Z",
      title: "Reusable Design Prompt Copy",
      content: "Build a crisp local-first sqlite search engine with deterministic provenance verification and zero network calls.",
    });

    // 3. Earlier AI draft + verbatim pasted self prompt -> origin:ai-drafted-pasted
    const aiDraftText = "The distributed consensus layer should batch write operations into atomic sqlite transactions with checksum verification before updating follower replicas.";
    const aiDraft = engine.append({
      author_role: "ai",
      shelf: "kept",
      source_platform: "claude",
      created_at: "2026-10-04T10:00:00Z",
      title: "AI Consensus Draft",
      content: aiDraftText,
    });
    const aiPasted = engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      created_at: "2026-10-05T10:00:00Z",
      title: "Pasted Consensus Draft",
      content: aiDraftText,
    });

    // 4. Hybrid prompt: pasted AI draft + human wrapper/edit lines -> origin:human-edited-ai with human_delta
    const humanEditedAi = engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      created_at: "2026-10-06T10:00:00Z",
      title: "Edited Consensus Prompt",
      content: [
        "Please tighten the retry budget and add juniperwrapperdelta logging:",
        aiDraftText,
        "Make sure rollback preserves every existing checksum safely.",
      ].join("\n"),
    });

    // 5. Unmatched external pasted spec with <pasted_content> & mission headers -> origin:external-pasted + wrapper human_delta
    const externalPasted = engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      created_at: "2026-10-07T10:00:00Z",
      title: "External Spec Paste",
      content: [
        "Summarize the risks of this external spec with cedarwrapperphrase noted:",
        "<pasted_content>",
        "# Mission: Deploy Global Mesh",
        "## 1. The Outcome",
        "All regions sync under fifty milliseconds with strict audit trails.",
        "## 3. Success Criteria",
        "- Zero data loss during partition recovery",
        "</pasted_content>",
      ].join("\n"),
    });

    // Verify direct unit classification for external mission headers without XML wrapper too
    const missionOnly = classifyProvenance(
      {
        engram_id: "eng_01MISSIONTEST000000000000000",
        author_role: "self",
        created_at: "2026-10-08T10:00:00Z",
        content: "Review this carefully:\n# Mission: Refactor Pipeline\n## 1. The Outcome\nFaster builds.\n## 3. Success Criteria\n- All tests pass",
      },
      [],
    );
    assert.equal(missionOnly.origin, "origin:external-pasted");
    assert.ok(missionOnly.human_delta?.includes("Review this carefully"));

    // Snapshot ledger bytes before backfill to prove ZERO NDJSON mutation
    const selfBytesBefore = readFileSync(join(engine.config.ledgerDir, PARTITION_FILES.self));
    const aiBytesBefore = readFileSync(join(engine.config.ledgerDir, PARTITION_FILES.ai));

    // Clear live-append provenance so dry-run proves backfill itself writes nothing on a legacy DB
    engine.index.clearProvenanceTables();

    const dry = backfillProvenance(engine, { apply: false });
    assert.equal(dry.mode, "dry-run");
    assert.equal(dry.classified, 6);
    assert.equal(dry.by_origin["origin:own"], 2);
    assert.equal(dry.by_origin["origin:own-reused"], 1);
    assert.equal(dry.by_origin["origin:ai-drafted-pasted"], 1);
    assert.equal(dry.by_origin["origin:human-edited-ai"], 1);
    assert.equal(dry.by_origin["origin:external-pasted"], 1);
    assert.equal(engine.index.getProvenance(ownLong.engram_id), null, "dry-run must not write");

    const applied = backfillProvenance(engine, { apply: true });
    assert.equal(applied.mode, "apply");
    assert.deepEqual(readFileSync(join(engine.config.ledgerDir, PARTITION_FILES.self)), selfBytesBefore);
    assert.deepEqual(readFileSync(join(engine.config.ledgerDir, PARTITION_FILES.ai)), aiBytesBefore);
    assert.equal(engine.verifyChains().every((r) => r.valid), true);

    // Check stored provenance records
    const pLong = engine.index.getProvenance(ownLong.engram_id)!;
    assert.equal(pLong.origin, "origin:own");
    assert.equal(pLong.boost_multiplier, 1.3);
    assert.equal(pLong.pasted_mixed_override, false);

    const pOrig = engine.index.getProvenance(ownOrig.engram_id)!;
    const pReused = engine.index.getProvenance(ownReused.engram_id)!;
    assert.equal(pOrig.origin, "origin:own");
    assert.equal(pOrig.boost_multiplier, 1.3);
    assert.equal(pReused.origin, "origin:own-reused");
    assert.equal(pReused.boost_multiplier, 1.0);
    assert.equal(pReused.canonical_origin_id, ownOrig.engram_id);
    assert.ok(
      engine.index.getWrittenNeighbors(ownReused.engram_id, "provenance").some((e) => e.target_id === ownOrig.engram_id),
      "own-reused must link via provenance synapse to canonical original",
    );

    const pAiPasted = engine.index.getProvenance(aiPasted.engram_id)!;
    assert.equal(pAiPasted.origin, "origin:ai-drafted-pasted");
    assert.equal(pAiPasted.pasted_mixed_override, true);
    assert.equal(pAiPasted.boost_multiplier, 0.9);
    assert.equal(pAiPasted.canonical_origin_id, aiDraft.engram_id);

    const pHybrid = engine.index.getProvenance(humanEditedAi.engram_id)!;
    assert.equal(pHybrid.origin, "origin:human-edited-ai");
    assert.ok(pHybrid.human_delta?.includes("juniperwrapperdelta"));
    assert.ok(pHybrid.human_delta?.includes("rollback preserves every existing checksum"));
    assert.ok(!pHybrid.human_delta?.includes("atomic sqlite transactions"));

    const pExt = engine.index.getProvenance(externalPasted.engram_id)!;
    assert.equal(pExt.origin, "origin:external-pasted");
    assert.ok(pExt.human_delta?.includes("cedarwrapperphrase"));
    assert.ok(!pExt.human_delta?.includes("Deploy Global Mesh"));

    // Long genuine essay STILL gets 1.3x boost in search & appears in recent_self
    const longHits = engine.index.search({ query: "bespokeoriginkeyword" });
    assert.equal(longHits.length, 1);
    assert.equal(longHits[0].origin, "origin:own");
    assert.ok(longHits[0].score > 1.3, `Expected 1.3x*1.15x boost on >500w genuine note, got ${longHits[0].score}`);
    assert.ok(engine.index.listRecentSelfEngrams(20).some((r) => r.engram_id === ownLong.engram_id));

    // recent_self excludes ai-drafted-pasted and external-pasted
    const recentSelfIds = new Set(engine.index.listRecentSelfEngrams(20).map((r) => r.engram_id));
    assert.ok(!recentSelfIds.has(aiPasted.engram_id));
    assert.ok(!recentSelfIds.has(externalPasted.engram_id));

    // Duplicate prompt_lineage_id hits collapse into 1 canonical hit + reused_count
    const reusedSearch = engine.index.search({ query: "provenance" });
    assert.equal(reusedSearch.length, 1);
    assert.equal(reusedSearch[0].engram_id, ownOrig.engram_id);
    assert.equal(reusedSearch[0].reused_count, 1);

    // Extracted human_delta is searchable in fts_human and personal scope!
    const deltaHumanHits = engine.index.searchLayer("human", "juniperwrapperdelta");
    assert.ok(deltaHumanHits.some((h) => h.engram_id === humanEditedAi.engram_id));
    const deltaExtHits = engine.index.search({ query: "cedarwrapperphrase", scope: "personal" });
    assert.ok(deltaExtHits.some((h) => h.engram_id === externalPasted.engram_id));

    // origin:ai-drafted-pasted is BLOCKED from author_scope: "self" Living Folio citations
    const citeCheck = verifyFolioCitations(
      [{
        id: "owner",
        heading: "Owner Notes",
        author_scope: "self",
        lines: [{ text: "Trying to cite pasted AI", citations: [aiPasted.engram_id] }],
      }],
      (id) => engine.index.getCitationMeta(id),
    );
    assert.equal(citeCheck.valid, false);
    assert.ok(citeCheck.errors.some((e) => e.includes("origin:ai-drafted-pasted")));

    const propRes = engine.policy.proposeFolioUpdate(
      { client_id: "agent", tier: "write" },
      {
        folio_id: "fol_provenance-check",
        sections: [{
          id: "owner",
          heading: "Owner",
          author_scope: "self",
          lines: [{ text: "Blocked", citations: [aiPasted.engram_id] }],
        }],
      },
    );
    assert.equal(propRes.ok, false);
    assert.equal(propRes.error, "CITATION_REJECTED");

    assert.throws(() =>
      engine.createFolio({
        slug: "blocked-folio",
        title: "Blocked",
        intent: "architecture",
        sections: [{
          id: "owner",
          heading: "Owner",
          author_scope: "self",
          lines: [{ text: "Blocked", citations: [aiPasted.engram_id] }],
        }],
      }),
    );
  } finally {
    engine.close();
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("Finding 3: Adapters route system-event envelopes in user-role lines to other + layer:system-event", () => {
  const env = makeTempEnv("cortex-finding3-");
  const engine = new CortexEngine({ homeDir: env.homeDir, dbPath: env.dbPath, vaultDir: env.vaultDir, routerMode: "off" });

  try {
    const envelopes = [
      "<system-reminder>Hook context injected</system-reminder>",
      "<task-notification>Task completed successfully</task-notification>",
      "<agent-message>Peer update from builder</agent-message>",
      "<cross-session-message>Sync ping</cross-session-message>",
      "<relay>Forwarded payload</relay>",
      "[SYSTEM NOTIFICATION] Background check finished",
    ];
    for (const s of envelopes) {
      assert.equal(isSystemEventEnvelope(s), true, `Expected system envelope: ${s}`);
    }
    assert.equal(isSystemEventEnvelope("Please refactor the sqlite search ranking."), false);

    // Claude Code adapter
    const claudeDir = join(env.root, "claude", "projects", "proj");
    mkdirSync(claudeDir, { recursive: true });
    const claudeLog = join(claudeDir, "sess-sys.jsonl");
    const claudeLines = [
      { type: "user", timestamp: "2026-10-10T10:00:00Z", sessionId: "sess-sys", message: { role: "user", content: "<system-reminder>Injected reminder text</system-reminder>" } },
      { type: "user", timestamp: "2026-10-10T10:00:01Z", sessionId: "sess-sys", message: { role: "user", content: "<task-notification>Job finished ok</task-notification>" } },
      { type: "user", timestamp: "2026-10-10T10:00:02Z", sessionId: "sess-sys", message: { role: "user", content: "<agent-message>Subagent report</agent-message>" } },
      { type: "user", timestamp: "2026-10-10T10:00:03Z", sessionId: "sess-sys", message: { role: "user", content: "Genuine human question about indexing." } },
    ];
    writeFileSync(claudeLog, claudeLines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
    const cChunk = new ClaudeCodeAdapter(join(env.root, "claude")).parseIncremental(claudeLog)!;
    assert.equal(cChunk.turns.length, 4);
    for (let i = 0; i < 3; i++) {
      assert.equal(cChunk.turns[i].author_role, "other");
      assert.ok(cChunk.turns[i].tags?.includes("layer:system-event"));
    }
    assert.equal(cChunk.turns[3].author_role, "self");
    assert.ok(!cChunk.turns[3].tags?.includes("layer:system-event"));

    // Antigravity adapter
    const agyLogs = join(env.root, "agy", "brain", "11111111-1111-1111-1111-111111111111", ".system_generated", "logs");
    mkdirSync(agyLogs, { recursive: true });
    const agyLog = join(agyLogs, "transcript_full.jsonl");
    const agyLines = [
      { type: "USER_INPUT", step_index: 0, created_at: "2026-10-10T11:00:00Z", content: "<cross-session-message>Ping from peer</cross-session-message>" },
      { type: "USER_INPUT", step_index: 1, created_at: "2026-10-10T11:00:01Z", content: "[SYSTEM NOTIFICATION] Cron fired" },
      { type: "USER_INPUT", step_index: 2, created_at: "2026-10-10T11:00:02Z", content: "<USER_REQUEST>Build the provenance module.</USER_REQUEST>" },
    ];
    writeFileSync(agyLog, agyLines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
    const aChunk = new AntigravityAdapter([join(env.root, "agy", "brain")]).parseIncremental(agyLog)!;
    assert.equal(aChunk.turns.length, 3);
    assert.equal(aChunk.turns[0].author_role, "other");
    assert.ok(aChunk.turns[0].tags?.includes("layer:system-event"));
    assert.equal(aChunk.turns[1].author_role, "other");
    assert.ok(aChunk.turns[1].tags?.includes("layer:system-event"));
    assert.equal(aChunk.turns[2].author_role, "self");

    // Ingesting them keeps system events out of fts_human and recent_self
    engine.ingestSession({
      session_id: cChunk.session_id,
      source_app: cChunk.source_app,
      source_platform: cChunk.source_platform,
      turns: cChunk.turns,
    });
    assert.equal(engine.index.searchLayer("human", "Injected reminder").length, 0);
    assert.equal(engine.index.searchLayer("human", "Job finished").length, 0);
    assert.equal(engine.index.listRecentSelfEngrams(20).length, 0);
  } finally {
    engine.close();
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("Section D.1 & D.2: 20-region brain-map, Murray's Law, Open Loops, redact_names_on_read, tier_unreadable, destination_status, person_said", () => {
  const env = makeTempEnv("cortex-d1d2-");
  const engine = new CortexEngine({ homeDir: env.homeDir, dbPath: env.dbPath, vaultDir: env.vaultDir, routerMode: "off" });

  try {
    // D.1: 20 regions across 8 lobes
    assert.equal(BRAIN_LOBES.length, 8);
    assert.equal(BRAIN_REGIONS_20.length, 20);
    assert.equal(new Set(BRAIN_REGIONS_20.map((r) => r.id)).size, 20);
    assert.equal(new Set(BRAIN_REGIONS_20.map((r) => r.lobe)).size, 8);

    // Sensory nerve routing
    assert.equal(routeSensoryNerve({ tags: ["artifact:image"], title: "diagram.png" }), "optic_nerve_II");
    assert.equal(routeSensoryNerve({ title: "Architecture screenshot review" }), "optic_nerve_II");
    assert.equal(routeSensoryNerve({ tags: ["voice-memo"], title: "standup.m4a" }), "cochlear_nerve_VIII");
    assert.equal(routeSensoryNerve({ title: "Audio memo from walk" }), "cochlear_nerve_VIII");
    assert.equal(routeSensoryNerve({ title: "Plain sqlite schema note" }), null);

    // Deterministic placement
    const p1 = assignBrainPlacement("eng_01AAAAAAAAAAAAAAAAAAAAAAAA");
    const p2 = assignBrainPlacement("eng_01AAAAAAAAAAAAAAAAAAAAAAAA");
    assert.deepEqual(p1, p2);
    assert.equal(p1.hash64.length, 16);

    // Murray's Law cbrt(flow)
    assert.equal(computeMurrayWeight(2.0, 27), 6.0);
    assert.equal(computeMurrayWeight(1.5, 8), 3.0);

    // Symmetric tract IDs
    assert.equal(
      computeTractId("hippocampus", "dorsolateral_pfc"),
      computeTractId("dorsolateral_pfc", "hippocampus"),
    );

    // Open Loops age buckets
    const now = Date.parse("2026-12-30T00:00:00Z");
    assert.equal(classifyOpenLoopBucket("2026-12-27T00:00:00Z", now), "<1w");
    assert.equal(classifyOpenLoopBucket("2026-12-10T00:00:00Z", now), "1-4w");
    assert.equal(classifyOpenLoopBucket("2026-11-01T00:00:00Z", now), "1-3m");
    assert.equal(classifyOpenLoopBucket("2026-08-01T00:00:00Z", now), ">3m");
    const buckets = bucketOpenLoops([
      { created_at: "2026-12-28T00:00:00Z" },
      { created_at: "2026-12-12T00:00:00Z" },
      { created_at: "2026-11-10T00:00:00Z" },
      { created_at: "2026-07-01T00:00:00Z" },
    ], now);
    assert.equal(buckets["<1w"].length, 1);
    assert.equal(buckets["1-4w"].length, 1);
    assert.equal(buckets["1-3m"].length, 1);
    assert.equal(buckets[">3m"].length, 1);

    // Additive spine_snapshot metadata
    const e1 = engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      title: "Met with Maria Santos about Astral Cortex",
      content: "Dr. Alan Turing and my friend Sarah reviewed the architecture with Maria Santos.",
      tags: ["artifact:image"],
    });
    const e2 = engine.append({
      author_role: "ai",
      shelf: "kept",
      source_platform: "claude",
      title: "Followup Notes",
      content: "Voice memo follow-up on cortex latency.",
      synapses: [{ target_id: e1.engram_id, relation: "provenance", weight: 0.8 }],
    });
    const snap = engine.index.getSpineSnapshot(10, "kept");
    assert.equal(snap.schema_version, "1.2.0");
    const n1 = snap.nodes.find((n) => n.engram_id === e1.engram_id)!;
    assert.equal(n1.region, "primary_visual_v1");
    assert.equal(n1.nerve, "optic_nerve_II");
    assert.equal(typeof n1.slot_index, "number");
    assert.ok((n1.murray_flow ?? 0) > 1.0);
    assert.ok(["<1w", "1-4w", "1-3m", ">3m"].includes(n1.open_loop_bucket!));
    assert.equal(snap.edges.length, 1);
    assert.ok(snap.edges[0].tract_id?.startsWith("tract:"));
    assert.ok((snap.edges[0].murray_flow ?? 0) > 0);
    assert.ok(e2.engram_id.startsWith("eng_"));

    // D.2: redact_names_on_read (persisted in SQLite meta table, default false)
    assert.equal(engine.index.getRedactNamesOnRead(), false);
    assert.equal(redactProperNames("Met with Maria Santos at Astral Cortex"), "Met with [REDACTED_NAME] at Astral Cortex");
    const readCtx = { client_id: "reader-app", tier: "read" as const };
    const beforeRedact = engine.policy.getEngram(readCtx, e1.engram_id).data as { title: string; content: string };
    assert.ok(beforeRedact.content.includes("Maria Santos"));

    engine.index.setRedactNamesOnRead(true);
    assert.equal(engine.index.getRedactNamesOnRead(), true);
    const afterRedact = engine.policy.getEngram(readCtx, e1.engram_id).data as { title: string; content: string };
    assert.ok(!afterRedact.title.includes("Maria Santos"));
    assert.ok(!afterRedact.content.includes("Maria Santos"));
    assert.ok(!afterRedact.content.includes("Alan Turing"));
    assert.ok(!afterRedact.content.includes("Sarah"));
    assert.ok(afterRedact.title.includes("Astral Cortex"));
    const searchRedacted = engine.policy.search(readCtx, { query: "architecture" }).data as {
      hits: Array<{ title: string; snippet: string }>;
    };
    assert.ok(!searchRedacted.hits[0].title.includes("Maria Santos"));
    assert.ok(!searchRedacted.hits[0].snippet.includes("Alan Turing"));

    // D.2: Fail-closed resolveClientTier() / tier_unreadable downgrade
    const corrupt = resolveClientTier("superadmin", { clientId: "bad-cfg", index: engine.index });
    assert.equal(corrupt.tier, "read");
    assert.equal(corrupt.degraded, true);
    assert.equal(corrupt.reason, "tier_unreadable");

    const thrown = resolveClientTier(() => { throw new Error("corrupt JSON"); }, { clientId: "broken-cfg", index: engine.index });
    assert.equal(thrown.tier, "read");
    assert.equal(thrown.degraded, true);
    assert.equal(thrown.reason, "tier_unreadable");

    const auditRows = engine.index.listAudit(10);
    assert.ok(auditRows.some((a) => a.client_id === "bad-cfg" && a.reason.includes("tier_unreadable")));
    assert.ok(auditRows.some((a) => a.client_id === "broken-cfg" && a.reason.includes("tier_unreadable")));

    // D.2: Per-client destination_status in agent_audit
    engine.index.setClientDestinationStatus("cloud-sync", "needs_approval");
    assert.equal(engine.index.getClientDestinationStatus("cloud-sync"), "needs_approval");
    assert.equal(engine.index.getClientDestinationStatus("local-default"), "local");
    engine.policy.search({ client_id: "cloud-sync", tier: "read" }, { query: "architecture" });
    const latestAudit = engine.index.listAudit(1)[0];
    assert.equal(latestAudit.client_id, "cloud-sync");
    assert.equal(latestAudit.destination_status, "needs_approval");

    // D.2: Explicit optional person_said on proposals
    const writeCtx = { client_id: "owner", tier: "write" as const };
    const pEng = engine.policy.proposeEngram(writeCtx, {
      title: "Correction",
      content: "Updated decision text",
      author_role: "self",
      person_said: "Keep the old archive note read-only.",
    }).data as { proposal_id: string; person_said?: string };
    assert.equal(pEng.person_said, "Keep the old archive note read-only.");
    assert.equal(engine.index.getProposal(pEng.proposal_id)?.person_said, "Keep the old archive note read-only.");

    const pFolio = engine.policy.proposeFolioUpdate(writeCtx, {
      folio_id: "fol_test-person-said",
      person_said: "Use my exact wording in the header.",
      sections: [{ id: "s1", heading: "Self", author_scope: "self", lines: [{ text: "Note", citations: [e1.engram_id] }] }],
    }).data as { proposal_id: string; person_said?: string };
    assert.equal(pFolio.person_said, "Use my exact wording in the header.");
    assert.equal(engine.index.getProposal(pFolio.proposal_id)?.person_said, "Use my exact wording in the header.");

    const ipcStage = handleIpcRequest(engine, {
      jsonrpc: "2.0",
      id: 99,
      method: "stage_proposal",
      params: {
        action: "append_engram",
        person_said: "Archive this under retro notes.",
        payload: { title: "Retro", content: "Details", author_role: "self" },
      },
    });
    const stagedProp = (ipcStage.result as { proposal: { proposal_id: string; person_said?: string } }).proposal;
    assert.equal(stagedProp.person_said, "Archive this under retro notes.");
    assert.equal(engine.index.getProposal(stagedProp.proposal_id)?.person_said, "Archive this under retro notes.");
  } finally {
    engine.close();
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("Auditor & Breaker Regressions: P1-1..P1-5, H-1..H-5, M-1..M-10, P2-3, L-2, L-3", () => {
  const env = makeTempEnv("cortex-regressions-");
  let engine = new CortexEngine({ homeDir: env.homeDir, dbPath: env.dbPath, vaultDir: env.vaultDir, routerMode: "off" });

  try {
    // M-8: computeMurrayWeight guards NaN, Infinity, <= 0
    assert.equal(computeMurrayWeight(2, Number.NaN), 0);
    assert.equal(computeMurrayWeight(2, Number.POSITIVE_INFINITY), 0);
    assert.equal(computeMurrayWeight(2, -5), 0);
    assert.equal(computeMurrayWeight(0, 8), 0);
    assert.equal(computeMurrayWeight(Number.NaN, 8), 0);

    // M-6: mid-line / unclosed system-event tags & [SYSTEM NOTIFICATION from ...]
    assert.equal(isSystemEventEnvelope("Prefix text <system-reminder>unclosed reminder"), true);
    assert.equal(isSystemEventEnvelope("Hello <task-notification>done"), true);
    assert.equal(isSystemEventEnvelope("[SYSTEM NOTIFICATION from daemon] ready"), true);

    // L-3: Object.create(null) does not throw in resolveClientTier
    const nullProto = resolveClientTier(Object.create(null) as unknown as string, { clientId: "null-proto", index: engine.index });
    assert.equal(nullProto.tier, "read");
    assert.equal(nullProto.degraded, true);
    assert.equal(nullProto.reason, "tier_unreadable");

    // H-1: destination_status === "disabled" denies fail-closed & corrupt meta -> "needs_approval"
    engine.index.setClientDestinationStatus("banned-client", "disabled");
    const deniedDisabled = engine.policy.search({ client_id: "banned-client", tier: "write" }, { query: "anything" });
    assert.equal(deniedDisabled.ok, false);
    assert.equal(deniedDisabled.error, "CLIENT_DISABLED");
    assert.ok(engine.index.listAudit(5).some((a) => a.client_id === "banned-client" && a.allowed === false && a.reason === "CLIENT_DISABLED"));
    engine.index.setMeta("dest_status:corrupt-client", "BOGUS_VALUE");
    assert.equal(engine.index.getClientDestinationStatus("corrupt-client"), "needs_approval");

    // M-10: improved redactProperNames
    assert.equal(redactProperNames("Al Smith called Dr. O'Brien"), "[REDACTED_NAME] called [REDACTED_NAME]");
    assert.equal(redactProperNames("JOHN SMITH met Bob and with Alice"), "[REDACTED_NAME] met [REDACTED_NAME] and with [REDACTED_NAME]");
    assert.equal(redactProperNames("Maria De La Cruz builds Astral Cortex"), "[REDACTED_NAME] builds Astral Cortex");

    // P1-2 / M-4 / M-5 / H-5 / L-2: legitimate kept memory_save + narrow synthetic + orphans + kept_leaks + trim
    const routerKept = engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "router",
      source_app: "astral-router ",
      title: "Legit Memory Save",
      content: "Important owner decision saved via router memory_save.",
      tags: ["decision "],
    });
    const humanMentioningSmokeWord = engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      title: "Human Hardware Note",
      content: "I laughed reading about zorbflux gaskets today.",
    });
    const leakedSys = engine.append({
      author_role: "other",
      shelf: "kept",
      source_platform: "claude",
      title: "Leaked Sys Event",
      content: "<task-notification>leaked</task-notification>",
      tags: ["layer:system-event "],
    });
    const leakedTool = engine.append({
      author_role: "other",
      shelf: "kept",
      source_platform: "claude",
      title: "Leaked Tool",
      content: "[Tool: bash]",
      tags: ["layer:tool "],
    });
    assert.ok(engine.index.listRecentSelfEngrams(20).some((r) => r.engram_id === routerKept.engram_id));
    assert.ok(engine.index.search({ query: "decision", scope: "personal" }).some((h) => h.engram_id === routerKept.engram_id));
    assert.equal(tagSyntheticEngrams(engine, { apply: false }).matched, 0, "must never match genuine human note mentioning smoke words");
    const orphanIds = new Set(engine.index.listOrphanEngrams(50).map((o) => o.engram_id));
    assert.ok(orphanIds.has(routerKept.engram_id));
    assert.ok(!orphanIds.has(leakedSys.engram_id));
    assert.ok(!orphanIds.has(leakedTool.engram_id));
    assert.ok(engine.index.getAuditIndexSummary().kept_leaks >= 2);

    // M-1 / H-2: live append provenance + timezone offsets + equal timestamp + Human t0 -> AI t1 -> Human t2
    const humanT0 = engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      created_at: "2026-11-01T10:00:00+08:00", // 02:00Z
      title: "Original Human Thought",
      content: "Deterministic local-first cryptographic ledgers guarantee verifiable history without cloud dependencies.",
    });
    const aiEchoT1 = engine.append({
      author_role: "ai",
      shelf: "kept",
      source_platform: "claude",
      created_at: "2026-11-01T03:00:00Z", // 1 hour AFTER humanT0
      title: "AI Echo",
      content: "Deterministic local-first cryptographic ledgers guarantee verifiable history without cloud dependencies.",
    });
    const humanReuseT2 = engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      created_at: "2026-11-01T04:00:00Z",
      title: "Human Reuse",
      content: "Deterministic local-first cryptographic ledgers guarantee verifiable history without cloud dependencies.",
    });
    const reuseProv = engine.index.getProvenance(humanReuseT2.engram_id)!;
    assert.equal(reuseProv.origin, "origin:own-reused", "Human t0 must beat later AI echo t1");
    assert.equal(reuseProv.canonical_origin_id, humanT0.engram_id);
    assert.notEqual(reuseProv.canonical_origin_id, aiEchoT1.engram_id);

    // Equal timestamps must NEVER misclassify self as ai-drafted-pasted
    const eqAi = engine.append({
      author_role: "ai",
      shelf: "kept",
      source_platform: "claude",
      created_at: "2026-11-02T00:00:00Z",
      title: "Equal Ts AI",
      content: "Shared exact sentence with identical timestamp for boundary testing verification.",
    });
    const eqSelf = engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      created_at: "2026-11-02T00:00:00Z",
      title: "Equal Ts Self",
      content: "Shared exact sentence with identical timestamp for boundary testing verification.",
    });
    assert.equal(engine.index.getProvenance(eqSelf.engram_id)?.origin, "origin:own");
    assert.ok(eqAi.engram_id.startsWith("eng_"));

    // Live append() blocks pasted AI immediately for author_scope: "self" Folio citation
    const liveAi = engine.append({
      author_role: "ai",
      shelf: "kept",
      source_platform: "claude",
      created_at: "2026-11-03T01:00:00Z",
      title: "Live AI Draft",
      content: "Sophisticated uniquepastedaitoken pipeline orchestrating deterministic sqlite checkpoints across ephemeral worker processes.",
    });
    const livePasted = engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      created_at: "2026-11-03T02:00:00Z",
      title: "Live Pasted AI",
      content: "Sophisticated uniquepastedaitoken pipeline orchestrating deterministic sqlite checkpoints across ephemeral worker processes.",
    });
    assert.equal(engine.index.getProvenance(livePasted.engram_id)?.origin, "origin:ai-drafted-pasted");
    assert.equal(
      verifyFolioCitations(
        [{ id: "s1", heading: "Self", author_scope: "self", lines: [{ text: "Leak", citations: [livePasted.engram_id] }] }],
        (id) => engine.index.getCitationMeta(id),
      ).valid,
      false,
    );

    // P1-3: scope="personal" must NOT match pasted body of hybrid origin:human-edited-ai
    const hybrid = engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      created_at: "2026-11-03T03:00:00Z",
      title: "Hybrid Edit",
      content: [
        "Apply my custom orchidhumanwrapper edit before merging:",
        "Sophisticated uniquepastedaitoken pipeline orchestrating deterministic sqlite checkpoints across ephemeral worker processes.",
      ].join("\n"),
    });
    assert.equal(engine.index.getProvenance(hybrid.engram_id)?.origin, "origin:human-edited-ai");
    assert.equal(
      engine.index.search({ query: "uniquepastedaitoken", scope: "personal" }).some((h) => h.engram_id === hybrid.engram_id),
      false,
      "personal scope must NOT match pasted AI body inside hybrid row",
    );
    assert.equal(
      engine.index.search({ query: "orchidhumanwrapper", scope: "personal" }).some((h) => h.engram_id === hybrid.engram_id),
      true,
      "personal scope MUST match human_delta inside hybrid row",
    );

    // P2-3: lineage collapse prefers origin:human-edited-ai over origin:ai-drafted-pasted
    const collapsedAiLineage = engine.index.search({ query: "uniquepastedaitoken" });
    const lineageHit = collapsedAiLineage.find((h) => h.prompt_lineage_id === liveAi.engram_id);
    assert.ok(lineageHit);
    assert.equal(lineageHit.origin, "origin:human-edited-ai");

    // M-3a: short (<8 word) reply must NOT trigger false-positive substring match against long AI doc
    const longAi = engine.append({
      author_role: "ai",
      shelf: "kept",
      source_platform: "claude",
      created_at: "2026-11-04T01:00:00Z",
      title: "Long AI Explanation",
      content: Array.from({ length: 800 }, (_, i) => `tok${i}`).join(" ") + " sounds good to me then let us proceed with the migration carefully and verify every checksum afterwards",
    });
    const shortReply = engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      created_at: "2026-11-04T02:00:00Z",
      title: "Short Reply",
      content: "sounds good to me",
    });
    assert.equal(engine.index.getProvenance(shortReply.engram_id)?.origin, "origin:own");

    // M-3b: 60-word edited excerpt from an 8,000-word AI message IS detected via raised shingle cap
    const hugeAiWords = Array.from({ length: 7900 }, (_, i) => `fillerword${i}`);
    const targetExcerpt = Array.from({ length: 60 }, (_, i) => `deepexcerpt${i}`).join(" ");
    const hugeAi = engine.append({
      author_role: "ai",
      shelf: "kept",
      source_platform: "claude",
      created_at: "2026-11-05T01:00:00Z",
      title: "Huge AI Message",
      content: hugeAiWords.slice(0, 4000).join(" ") + " " + targetExcerpt + " " + hugeAiWords.slice(4000).join(" "),
    });
    const editedExcerpt = engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      created_at: "2026-11-05T02:00:00Z",
      title: "Edited Excerpt",
      content: `My short intro note here:\n${targetExcerpt}`,
    });
    assert.equal(engine.index.getProvenance(editedExcerpt.engram_id)?.origin, "origin:human-edited-ai");
    assert.equal(engine.index.getProvenance(editedExcerpt.engram_id)?.canonical_origin_id, hugeAi.engram_id);
    assert.ok(longAi.engram_id.startsWith("eng_"));

    // M-2: repeated backfillProvenance({ apply: true }) emits ZERO duplicate synapse lines in sync-meta.ndjson
    backfillProvenance(engine, { apply: true });
    const countSynapses = () => readSyncMeta(env.homeDir, null).filter((r) => r.type === "synapse").length;
    const synAfter1 = countSynapses();
    backfillProvenance(engine, { apply: true });
    const synAfter2 = countSynapses();
    assert.equal(synAfter2, synAfter1, "repeated backfill --apply must be idempotent with 0 duplicate synapse lines");

    // P1-1 / H-4: reopen must NOT restore raw pasted AI text into fts_human, AND rebuild preserves Folio blocking via tags
    engine.close();
    engine = new CortexEngine({ homeDir: env.homeDir, dbPath: env.dbPath, vaultDir: env.vaultDir, routerMode: "off" });
    assert.equal(
      engine.index.searchLayer("human", "uniquepastedaitoken").some((h) => h.engram_id === livePasted.engram_id),
      false,
      "backfillDualFtsIfNeeded on reopen must NOT restore pasted AI content into fts_human",
    );
    // H-4: rebuild() preserves snapshotted engram_provenance for incoming ledger rows so fts_human
    // never gets re-contaminated with origin:ai-drafted-pasted or hybrid pasted bodies, and Folio blocking stays intact.
    const allEngrams = engine.ledger.readAll();
    engine.index.rebuild(allEngrams);
    assert.equal(engine.index.getProvenance(livePasted.engram_id)?.origin, "origin:ai-drafted-pasted", "rebuild preserves engram_provenance");
    assert.equal(
      engine.index.searchLayer("human", "uniquepastedaitoken").some((h) => h.engram_id === livePasted.engram_id),
      false,
      "rebuild must NOT re-contaminate fts_human with origin:ai-drafted-pasted content",
    );
    assert.equal(
      verifyFolioCitations(
        [{ id: "s1", heading: "Self", author_scope: "self", lines: [{ text: "Leak", citations: [livePasted.engram_id] }] }],
        (id) => engine.index.getCitationMeta(id),
      ).valid,
      false,
      "preserved engram_provenance must still block author_scope='self' after rebuild",
    );
    // Also confirm tags_json fallback alone blocks if provenance row is manually removed
    engine.index.clearProvenanceTables();
    engine.index.mergeEngramTags(livePasted.engram_id, ["origin:ai-drafted-pasted"]);
    assert.equal(
      verifyFolioCitations(
        [{ id: "s1", heading: "Self", author_scope: "self", lines: [{ text: "Leak", citations: [livePasted.engram_id] }] }],
        (id) => engine.index.getCitationMeta(id),
      ).valid,
      false,
      "tags_json origin:ai-drafted-pasted must still block author_scope='self' when provenance row absent",
    );

    // M-9: redact_names_on_read applies across spineSnapshot, syncBrief, and readResource surfaces
    const namedNote = engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      title: "Reviewed with Elena Vance",
      content: "Spoke with Marcus Chen about deployment.",
    });
    engine.index.setRedactNamesOnRead(true);
    const rCtx = { client_id: "r1", tier: "suggest" as const };
    const spineRed = JSON.stringify(engine.policy.spineSnapshot(rCtx, 50, "kept").data);
    assert.ok(!spineRed.includes("Elena Vance"));
    const briefRed = JSON.stringify(engine.policy.syncBrief(rCtx, { limit: 50, scope: "all" }).data);
    assert.ok(!briefRed.includes("Elena Vance"));
    const resEngrams = engine.policy.readResource(rCtx, "cortex://engrams").data!.text;
    assert.ok(!resEngrams.includes("Elena Vance"));
    const resOne = engine.policy.readResource(rCtx, `cortex://engram/${namedNote.engram_id}`).data!.text;
    assert.ok(!resOne.includes("Elena Vance") && !resOne.includes("Marcus Chen"));
    const resSpine = engine.policy.readResource(rCtx, "cortex://graph/spine").data!.text;
    assert.ok(!resSpine.includes("Elena Vance"));

    // H-1-EXTRA: getFolio() & cortex://folio/<slug> & cortex://folios redact names when redact_names_on_read is ON
    const namedFolio = engine.createFolio({
      slug: "named-folio-check",
      title: "Architecture with Elena Vance",
      intent: "architecture",
      sections: [{
        id: "owner",
        heading: "Meeting with Marcus Chen",
        author_scope: "self",
        lines: [{ text: "Decided next steps with Elena Vance and Dr. O'Brien.", citations: [namedNote.engram_id] }],
      }],
    });
    const folioRes = engine.policy.getFolio(rCtx, namedFolio.folio_id).data as { folio: { title: string; sections: Array<{ heading: string; lines: Array<{ text: string }> }> }; markdown: string };
    assert.ok(!folioRes.folio.title.includes("Elena Vance"));
    assert.ok(!folioRes.folio.sections[0].heading.includes("Marcus Chen"));
    assert.ok(!folioRes.folio.sections[0].lines[0].text.includes("Elena Vance"));
    assert.ok(!folioRes.folio.sections[0].lines[0].text.includes("O'Brien"));
    assert.ok(!folioRes.markdown.includes("Elena Vance") && !folioRes.markdown.includes("Marcus Chen"));
    const resFolioOne = engine.policy.readResource(rCtx, `cortex://folio/named-folio-check`).data!.text;
    assert.ok(!resFolioOne.includes("Elena Vance") && !resFolioOne.includes("Marcus Chen") && !resFolioOne.includes("O'Brien"));
    const resFoliosList = engine.policy.readResource(rCtx, "cortex://folios").data!.text;
    assert.ok(!resFoliosList.includes("Elena Vance"));
    assert.ok(humanMentioningSmokeWord.engram_id.startsWith("eng_"));
  } finally {
    engine.close();
    rmSync(env.root, { recursive: true, force: true });
  }
});
