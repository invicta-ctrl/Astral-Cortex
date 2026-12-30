import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readVaultConfig } from "../src/config.js";
import { CortexEngine } from "../src/engine.js";
import { generateDigests } from "../src/ingest/digest.js";
import { parseMarkdownExport } from "../src/ingest/unpacker.js";
import {
  clampGain,
  computeOutcomeCalibration,
  decayTowardNeutral,
  getCalibratedThresholds,
  GRANITE_MODEL_ID,
  LEARNING_EXPLORATION_RATE,
  LEARNING_HALF_LIFE_DAYS,
  LEARNING_MAX_GAIN,
  recordLearningOutcome,
  resolveSyncMetaPath,
  runRecursiveEnrichment,
  SELF_LEARNING_STATE_MAX_BYTES,
  ucb1Bonus,
  writeSelfLearningState,
} from "../src/jobs/index.js";
import {
  applyGuardedReorg,
  createReorgSnapshot,
  extractWikilinks,
  renderReorgProposalsMarkdown,
  runDeterministicChecks,
  scanInboxImportsSemantic,
  sha256File,
  verifyReorgPlan,
} from "../src/vault/reorg.js";
import { FrontmatterParser } from "../src/workers/tier2-indexers.js";

const DAY_MS = 86_400_000;

function makeTempDir(prefix: string): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function makeTempEngine(): { dir: string; engine: CortexEngine; cleanup: () => void } {
  const { dir, cleanup } = makeTempDir("cortex-selflearn-");
  const engine = new CortexEngine({
    homeDir: dir,
    dbPath: join(dir, "index", "cortex.sqlite"),
  });
  return {
    dir,
    engine,
    cleanup: () => {
      engine.close();
      cleanup();
    },
  };
}

function writeVaultFile(root: string, rel: string, content: string): string {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, content, "utf8");
  return abs;
}

test("20 consecutive failures clamp strictly at -0.20, keep UCB1 exploration > 0, and decay smoothly to ~0.0", () => {
  const t0 = Date.parse("2026-01-01T00:00:00.000Z");
  const failures = Array.from({ length: 20 }, (_, i) => ({
    action: "dismiss" as const,
    ts: t0 + i * 1000,
  }));

  const at0 = computeOutcomeCalibration(failures, t0 + 20_000);
  assert.equal(at0.gain, -LEARNING_MAX_GAIN);
  assert.equal(at0.threshold_offset, LEARNING_MAX_GAIN);
  assert.equal(at0.dismisses, 20);
  assert.ok(at0.ucb1_bonus > 0 && at0.ucb1_bonus <= LEARNING_MAX_GAIN);

  // Neutral exponential decay checks (half-life = 10 days)
  const at7 = computeOutcomeCalibration(failures, t0 + 20_000 + 7 * DAY_MS);
  const at10 = computeOutcomeCalibration(failures, t0 + 20_000 + 10 * DAY_MS);
  const at14 = computeOutcomeCalibration(failures, t0 + 20_000 + 14 * DAY_MS);
  const at28 = computeOutcomeCalibration(failures, t0 + 20_000 + 28 * DAY_MS);

  assert.ok(at7.gain < 0 && at7.gain > -0.2, `expected 7d decay in (-0.2, 0), got ${at7.gain}`);
  assert.ok(Math.abs(at10.gain - -0.1) < 0.001, `expected 10d half-life ~-0.10, got ${at10.gain}`);
  assert.ok(at14.gain > at10.gain && at14.gain < 0);
  assert.ok(Math.abs(at28.gain) < 0.035, `expected 28d decay near 0.0, got ${at28.gain}`);
  assert.ok(at0.gain < at7.gain && at7.gain < at10.gain && at10.gain < at14.gain && at14.gain < at28.gain);

  // Pure helper invariants
  assert.equal(clampGain(5), LEARNING_MAX_GAIN);
  assert.equal(clampGain(-5), -LEARNING_MAX_GAIN);
  assert.equal(clampGain(Number.NaN), 0);
  assert.ok(Math.abs(decayTowardNeutral(0.2, LEARNING_HALF_LIFE_DAYS) - 0.1) < 1e-6);
  assert.ok(ucb1Bonus(50, 0, LEARNING_EXPLORATION_RATE) > ucb1Bonus(50, 50, LEARNING_EXPLORATION_RATE));

  // SQLite persistence via recordLearningOutcome + getCalibratedThresholds
  const { engine, cleanup } = makeTempEngine();
  try {
    for (let i = 0; i < 20; i++) {
      recordLearningOutcome(engine.index, {
        action: "dismiss",
        reason: "noise",
        ts: new Date(t0 + i * 1000).toISOString(),
      });
    }
    const calNow = getCalibratedThresholds(engine.index, { nowMs: t0 + 20_000 });
    assert.equal(calNow.gain, -0.2);
    assert.equal(calNow.effective_min_top1, 0.85);
    const calLater = getCalibratedThresholds(engine.index, { nowMs: t0 + 20_000 + 20 * DAY_MS });
    assert.ok(Math.abs(calLater.gain - -0.05) < 0.001);
  } finally {
    cleanup();
  }
});

test("2-hop recursive enrichment guards cyclic graph (A->B->C->A), halts in <200ms, proposes cluster, prunes weak inferred only", async () => {
  const { dir, engine, cleanup } = makeTempEngine();
  try {
    const a = engine.append({
      title: "Bridge Structural Beam Design A",
      content: "structural engineering beam column rebar footing design blueprint nscp milestone",
      author_role: "self",
      source_platform: "local",
      project_slug: "bridge-alpha",
      tags: ["structural", "design"],
    });
    const b = engine.append({
      title: "Bridge Structural Beam Design B",
      content: "structural engineering beam column rebar shear wall loading blueprint nscp milestone",
      author_role: "self",
      source_platform: "local",
      project_slug: "bridge-alpha",
      tags: ["structural", "design"],
    });
    const c = engine.append({
      title: "Bridge Structural Beam Design C",
      content: "structural engineering beam column footing seismic load blueprint nscp milestone",
      author_role: "self",
      source_platform: "local",
      project_slug: "bridge-alpha",
      tags: ["structural", "design"],
    });
    const d = engine.append({
      title: "Distant Hop 3 Node",
      content: "completely unrelated cooking recipe pasta basil",
      author_role: "self",
      source_platform: "local",
      project_slug: "kitchen",
      tags: ["cooking"],
    });

    const selfLedgerPath = join(dir, "ledger", "self", "engrams_self.ndjson");
    const selfLedgerBefore = existsSync(selfLedgerPath) ? readFileSync(selfLedgerPath, "utf8") : "";

    // Build cycle A -> B -> C -> A plus a Hop-3 tail C -> D
    engine.index.upsertSynapse(a.engram_id, b.engram_id, "authored", 0.20); // weak weight, MUST survive because authored!
    engine.index.upsertSynapse(b.engram_id, c.engram_id, "provenance", 0.15); // weak weight, MUST survive because provenance!
    engine.index.upsertSynapse(c.engram_id, a.engram_id, "inferred", 0.18); // weak inferred, MUST be pruned!
    engine.index.upsertSynapse(c.engram_id, d.engram_id, "inferred", 0.90); // Hop-3 edge: must NOT expand to d!

    const report = await runRecursiveEnrichment(engine.index, dir, {
      engramIds: [a.engram_id],
      rulesOnly: true,
      modelId: GRANITE_MODEL_ID,
    });

    assert.equal(report.max_hops, 2);
    assert.ok(report.elapsed_ms < 200, `expected < 200ms, got ${report.elapsed_ms}ms`);
    assert.equal(report.cycle_guarded, true);
    assert.deepEqual(report.hop1_enriched, [a.engram_id]);
    assert.ok(report.hop2_inspected.includes(b.engram_id));
    assert.ok(report.hop2_inspected.includes(c.engram_id));
    assert.ok(!report.hop2_inspected.includes(d.engram_id), "Hop 2 hard stop must not recurse to Hop 3 node D");
    assert.ok(report.synapses_pruned >= 1, "weak inferred edge (<0.35) must be pruned");

    // Verify cluster proposal for >= 3 connected bridge-alpha notes
    assert.ok(
      report.cluster_proposals.some((p) => p.kind === "project_slug" && p.note_count >= 3 && p.cluster_key.includes("bridge-alpha")),
      `expected bridge-alpha cluster proposal, got ${JSON.stringify(report.cluster_proposals)}`,
    );

    // Verify authored & provenance edges survived despite weights < 0.35, and weak inferred edge was deleted
    const edgesA = engine.index.getWrittenNeighbors(a.engram_id);
    assert.ok(edgesA.some((e) => e.relation === "authored" && e.target_id === b.engram_id));
    assert.ok(!edgesA.some((e) => e.relation === "inferred" && e.source_id === c.engram_id && e.target_id === a.engram_id));
    const edgesB = engine.index.getWrittenNeighbors(b.engram_id);
    assert.ok(edgesB.some((e) => e.relation === "provenance" && e.target_id === c.engram_id));

    // Verify Option A separation: engrams_self.ndjson untouched; sync-meta.ndjson has cluster_proposal
    const selfLedgerAfter = existsSync(selfLedgerPath) ? readFileSync(selfLedgerPath, "utf8") : "";
    assert.equal(selfLedgerAfter, selfLedgerBefore);
    const syncMetaText = readFileSync(resolveSyncMetaPath(dir), "utf8");
    assert.ok(syncMetaText.includes('"cluster_proposal"'));
  } finally {
    cleanup();
  }
});

test("system_readme: true and index: false files are excluded from parsing, FTS5, hybrid search, and personal counts", () => {
  const parser = new FrontmatterParser();
  const sysNote = parser.parse("---\nsystem_readme: true\nindex: false\n---\n# Folder Guide\nquantumbridge unique token\n");
  assert.equal(sysNote.isSystemReadme, true);
  assert.equal(sysNote.isIndexExcluded, true);
  assert.ok(sysNote.tags.includes("system:readme"));
  assert.ok(sysNote.tags.includes("index:false"));

  const idxFalseOnly = parser.parse("---\nindex: false\n---\n# Hidden Note\n");
  assert.equal(idxFalseOnly.isSystemReadme, false);
  assert.equal(idxFalseOnly.isIndexExcluded, true);

  // Markdown unpacker skips system_readme / index:false files completely
  assert.equal(parseMarkdownExport("---\nsystem_readme: true\n---\n# System\nsecretword\n", "README.md").length, 0);
  assert.equal(parseMarkdownExport("---\nindex: false\n---\n# Skip\nsecretword\n", "skip.md").length, 0);

  const { engine, cleanup } = makeTempEngine();
  try {
    engine.append({
      title: "Personal Note",
      content: "quantumbridge personal engineering decision",
      author_role: "self",
      source_platform: "local",
    });
    engine.append({
      title: "System Folder README",
      content: "---\nsystem_readme: true\nindex: false\n---\n# Folder README\nquantumbridge folder docs",
      author_role: "self",
      source_platform: "local",
    });
    engine.append({
      title: "Tag Excluded README",
      content: "quantumbridge tagged readme docs",
      author_role: "self",
      source_platform: "local",
      tags: ["system:readme"],
    });
    const vecEng = engine.append({
      title: "Vector Excluded Note",
      content: "---\nindex: false\n---\n# Hidden\nquantumbridge hidden vector",
      author_role: "self",
      source_platform: "local",
    });
    const qVec = new Float32Array([1, 0, 0, 0]);
    assert.equal(engine.index.upsertEngramVector(vecEng.engram_id, "test-model", qVec), false);

    assert.equal(engine.index.search({ query: "quantumbridge" }).length, 1);
    assert.equal(engine.index.search({ query: "quantumbridge", include_system_readmes: true }).length, 4);
    assert.equal(engine.index.hybridSearchInt8("quantumbridge", { modelId: "test-model", queryVector: qVec }).length, 1);
    assert.equal(engine.index.searchLayer("human", "quantumbridge").length, 1);
    assert.equal(engine.index.countPersonalEngrams(), 1);
    assert.equal(engine.index.countPersonalEngrams({ includeSystemReadmes: true }), 4);
  } finally {
    cleanup();
  }
});

test("self-learning-state.json is < 2 KB, defaults to 7-day shadow-log mode, and wires into cortex digest", () => {
  const { dir, engine, cleanup } = makeTempEngine();
  try {
    const stateDir = join(dir, "state");
    const digestsDir = join(dir, "digests");

    const first = writeSelfLearningState(engine.index, {
      stateDir,
      router: { bandits: 4, exploration: 0.08 },
      bridge: { breaker_open: false },
      watchdog: { wal_bytes: 1024 },
      nowMs: Date.parse("2026-05-01T00:00:00.000Z"),
    });
    assert.ok(first.bytes < SELF_LEARNING_STATE_MAX_BYTES, `expected < 2048 bytes, got ${first.bytes}`);
    assert.equal(first.state.mode, "shadow-log");
    assert.equal(first.state.auto_apply, false);
    assert.equal(first.state.verified_by_eval_golden, false);
    assert.equal(first.state.bounds.max_gain, 0.2);
    assert.equal(first.state.bounds.half_life_days, 10);
    assert.equal(first.state.bounds.exploration_rate, 0.08);
    assert.equal(first.state.shadow_until, "2026-05-08T00:00:00.000Z");

    // Re-running via generateDigests preserves shadow_started_at and emits self-learning-state.json
    const digest = generateDigests(engine.index, digestsDir, {
      handoffsDir: join(dir, "handoffs"),
      workspaceRoot: dir,
      stateDir,
    });
    assert.ok(digest.files.some((f) => f.name === "self-learning-state.json"));
    const reread = JSON.parse(readFileSync(join(stateDir, "self-learning-state.json"), "utf8"));
    assert.equal(reread.shadow_started_at, "2026-05-01T00:00:00.000Z");
    assert.equal(reread.auto_apply, false);
  } finally {
    cleanup();
  }
});

test("reorg engine & reorg-guard enforce snapshot, duplicate/wikilink checks, semantic scan, hard aborts, and clean apply", async () => {
  const { dir: vaultDir, cleanup: cleanVault } = makeTempDir("cortex-mock-vault-");
  const { dir: outDir, cleanup: cleanOut } = makeTempDir("cortex-mock-out-");
  try {
    // Build mock Vault with panel-briefs duplicate basenames, note-relative wikilink, broken link, legacy dirs & secret
    writeVaultFile(vaultDir, "99-System/Memoria/vault.json", JSON.stringify({ vault_name: "mock", exclude_system_readmes: true }));
    writeVaultFile(vaultDir, "99-System/Cortex/old.md", "# Legacy Cortex\n");
    writeVaultFile(vaultDir, "99-System/Graphify/old.md", "# Legacy Graphify\n");
    writeVaultFile(vaultDir, "99-System/Legacy-Knowledge-Refresh/old.md", "# Legacy Refresh\n");
    writeVaultFile(vaultDir, "01-Projects/Astral-Suite/legacy.md", "# Retire Me\n");
    writeVaultFile(vaultDir, "02-Areas/Astral-Suite-Governance/legacy.md", "# Retire Gov\n");
    const impNote = writeVaultFile(
      vaultDir,
      "01-Projects/Important/overview.md",
      "# Overview\nSee [[evidence/2026-12-01-onboarding-remediation|evidence]] and `[[IgnoredInline]]`.\n```md\n[[IgnoredFence]]\n```\n",
    );
    writeVaultFile(vaultDir, "01-Projects/Important/evidence/2026-12-01-onboarding-remediation.md", "# Evidence\n");
    writeVaultFile(vaultDir, "01-Projects/Important/index.md", "# Dup A\n");
    writeVaultFile(vaultDir, "02-Areas/General/index.md", "# Dup B\n");
    writeVaultFile(vaultDir, "03-Resources/Ref.md", "# Ref\nBroken [[NoSuchNote]]\n");
    const fakeGhTok = ["ghp", "1234567890abcdefghij1234567890"].join("_");
    writeVaultFile(vaultDir, "04-Archives/secret-sample.md", `token=${fakeGhTok}\n`);
    writeVaultFile(
      vaultDir,
      "00-Inbox/step-by-step-guide.md",
      "# Setup Guide\nstep steps runbook checklist install setup command deploy\n",
    );
    writeVaultFile(
      vaultDir,
      "00-Inbox/README.md",
      "---\nsystem_readme: true\nindex: false\n---\n# Inbox README\n",
    );
    writeVaultFile(
      vaultDir,
      "90-Imports/Dropzone/imported/old-dump.md",
      "# Already Imported\nstep steps runbook checklist install setup command deploy\n",
    );

    assert.equal(readVaultConfig(vaultDir)?.vault_name, "mock");
    assert.equal(readVaultConfig(outDir), null);

    // Wikilink extractor strips code fences & inline code
    assert.deepEqual(
      extractWikilinks("[[Real|Alias]] `[[Code]]`\n```\n[[Fence]]\n```\n[[Heading#Sec]]"),
      ["Real", "Heading"],
    );

    // Stage 0 snapshot
    const snapPath = join(outDir, "snapshot.json");
    const snap = createReorgSnapshot(vaultDir, snapPath);
    assert.ok(snap.file_count >= 12);
    assert.ok(existsSync(snapPath));

    // Stage 1 deterministic checks
    const checks = runDeterministicChecks(vaultDir, { extraLegacyDirs: ["Legacy-Knowledge-Refresh"] });
    assert.equal(checks.zoneAudit.has_vault_config, true);
    assert.deepEqual(checks.zoneAudit.legacy_99_system.sort(), ["Cortex", "Graphify", "Legacy-Knowledge-Refresh"]);
    assert.equal(checks.linkIntegrity.duplicate_group_count, 3);
    assert.ok(checks.linkIntegrity.duplicate_basename_groups.some((g) => g.basename === "index" && g.paths.length === 2));
    assert.ok(checks.linkIntegrity.duplicate_basename_groups.some((g) => g.basename === "old" && g.paths.length === 3));
    assert.ok(checks.linkIntegrity.duplicate_basename_groups.some((g) => g.basename === "legacy" && g.paths.length === 2));
    assert.equal(checks.linkIntegrity.broken_count, 1);
    assert.equal(checks.linkIntegrity.broken_links[0]?.target, "NoSuchNote");
    assert.equal(checks.privacyScan.findings_count, 1);
    assert.ok(!renderReorgProposalsMarkdown({
      generated_at: new Date().toISOString(),
      vault_name: "mock",
      checks,
      semantic: { scanned_count: 0, skipped_system_readmes: 0, skipped_dropzone_imported: 0, proposals: [] },
    }).includes(["ghp", "1234567890"].join("_")));

    // Stage 2 semantic scan skips Dropzone/imported & system_readme
    const sem = await scanInboxImportsSemantic(vaultDir);
    assert.equal(sem.skipped_system_readmes, 1);
    assert.equal(sem.skipped_dropzone_imported, 1);
    assert.ok(sem.proposals.some((p) => p.rel_path === "00-Inbox/step-by-step-guide.md" && p.suggested_zone === "03-Resources"));

    // Stage 4 reorg-guard ABORT tests (zero mutations on every single breach!)
    const impHashBefore = sha256File(impNote);

    const memoriaAbort = applyGuardedReorg(vaultDir, {
      moves: [{ from: "memoria/src/index.ts", to: "04-Archives/oops.ts" }],
    }, { apply: true });
    assert.equal(memoriaAbort.aborted, true);
    assert.ok(memoriaAbort.verification.memoria_touched > 0);

    const spatialAbort = applyGuardedReorg(vaultDir, {
      moves: [{ from: "01-Projects/Important/overview.md", to: "04-Archives/overview.md" }],
    }, { apply: true });
    assert.equal(spatialAbort.aborted, true);
    assert.ok(spatialAbort.verification.violations.some((v) => v.invariant === "spatial_memory_guard"));
    assert.equal(sha256File(impNote), impHashBefore);

    const hashAbort = applyGuardedReorg(vaultDir, {
      moves: [{ from: "00-Inbox/step-by-step-guide.md", to: "03-Resources/step-by-step-guide.md", expected_sha256: "deadbeef" }],
    }, { apply: true });
    assert.equal(hashAbort.aborted, true);
    assert.ok(hashAbort.verification.violations.some((v) => v.invariant === "sha256_conservation"));

    const deleteAbort = applyGuardedReorg(vaultDir, {
      deletes: ["04-Archives/secret-sample.md"],
    }, { apply: true });
    assert.equal(deleteAbort.aborted, true);
    assert.ok(deleteAbort.verification.violations.some((v) => v.invariant === "unauthorized_deletion"));

    const readmeAbort = applyGuardedReorg(vaultDir, {
      readmeWrites: [{ path: "03-Resources/README.md", content: "# Missing Frontmatter\n" }],
    }, { apply: true });
    assert.equal(readmeAbort.aborted, true);
    assert.ok(readmeAbort.verification.violations.some((v) => v.invariant === "readme_frontmatter"));

    // Newly broken wikilink abort
    writeVaultFile(vaultDir, "00-Inbox/TargetNote.md", "# Target\n");
    writeVaultFile(vaultDir, "00-Inbox/Linker.md", "Links to [[00-Inbox/TargetNote]]\n");
    const brokenLinkAbort = applyGuardedReorg(vaultDir, {
      moves: [{ from: "00-Inbox/TargetNote.md", to: "03-Resources/MovedTarget.md" }],
    }, { apply: true });
    assert.equal(brokenLinkAbort.aborted, true);
    assert.ok(brokenLinkAbort.verification.violations.some((v) => v.invariant === "broken_wikilinks"));

    // Valid plan: moves TargetNote, updates Linker wikilink, writes valid dual-purpose README, retires approved dir
    const targetHash = sha256File(join(vaultDir, "00-Inbox/TargetNote.md"));
    const validPlan = {
      moves: [
        { from: "00-Inbox/TargetNote.md", to: "03-Resources/MovedTarget.md", expected_sha256: targetHash },
      ],
      linkUpdates: [
        { path: "00-Inbox/Linker.md", from_link: "00-Inbox/TargetNote", to_link: "03-Resources/MovedTarget" },
      ],
      readmeWrites: [
        { path: "03-Resources/README.md", content: "---\nsystem_readme: true\nindex: false\n---\n# Resources Guide\n" },
      ],
      deletes: ["01-Projects/Astral-Suite"],
    };

    const verifyOk = verifyReorgPlan(vaultDir, validPlan);
    assert.equal(verifyOk.ok, true, JSON.stringify(verifyOk.violations));
    assert.equal(verifyOk.memoria_touched, 0);
    assert.equal(verifyOk.sha256_conserved, true);
    assert.equal(verifyOk.newly_broken_links, 0);

    // Refined Memoria & README overwrite guards
    const handoffMemAbort = verifyReorgPlan(vaultDir, {
      creates: [{ path: "ai-sessions/handoffs/memoria.json", content: "{}" }],
    });
    assert.equal(handoffMemAbort.ok, false);
    assert.ok(handoffMemAbort.memoria_touched > 0);

    const astralMemAbort = verifyReorgPlan(vaultDir, {
      readmeWrites: [{ path: "_astral/memoria/README.md", content: "---\nsystem_readme: true\nindex: false\n---\n# No\n" }],
    });
    assert.equal(astralMemAbort.ok, false);
    assert.ok(astralMemAbort.memoria_touched > 0);

    const allowedVaultMemReadme = verifyReorgPlan(vaultDir, {
      creates: [{ path: "99-System/Memoria", kind: "dir" }],
      readmeWrites: [
        { path: "99-System/Memoria/README.md", content: "---\nsystem_readme: true\nindex: false\n---\n# Memoria Config\n" },
        { path: "01-Projects/Memoria/README.md", content: "---\nsystem_readme: true\nindex: false\n---\n# Memoria Project\n" },
      ],
    });
    assert.equal(allowedVaultMemReadme.ok, true, JSON.stringify(allowedVaultMemReadme.violations));
    assert.equal(allowedVaultMemReadme.memoria_touched, 0);

    const overwriteReadmeAbort = verifyReorgPlan(vaultDir, {
      readmeWrites: [
        { path: "00-Inbox/README.md", content: "---\nsystem_readme: true\nindex: false\n---\n# Overwrite\n" },
      ],
    });
    assert.equal(overwriteReadmeAbort.ok, false);
    assert.ok(overwriteReadmeAbort.violations.some((v) => v.invariant === "spatial_memory_guard"));

    const applied = applyGuardedReorg(vaultDir, validPlan, { apply: true });
    assert.equal(applied.ok, true);
    assert.equal(applied.applied, true);
    assert.equal(applied.rolled_back, false);
    assert.equal(sha256File(join(vaultDir, "03-Resources/MovedTarget.md")), targetHash);
    assert.equal(existsSync(join(vaultDir, "01-Projects/Astral-Suite")), false);
    assert.equal(applied.post_broken_links, checks.linkIntegrity.broken_count);
  } finally {
    cleanVault();
    cleanOut();
  }
});

test("Wave 3 regressions: nested .obsidian guard, creates overwrite/spatial/duplicate-from, symlink escape, case-only rename, and net-zero broken-link swap", () => {
  const { dir: vaultDir, cleanup: cleanVault } = makeTempDir("cortex-reorg-reg-");
  const { dir: outsideDir, cleanup: cleanOutside } = makeTempDir("cortex-reorg-outside-");
  try {
    // Vault root .obsidian MUST be skipped in snapshot, while nested .obsidian MUST be captured!
    writeVaultFile(vaultDir, ".obsidian/app.json", '{"root":true}\n');
    const nestedObs = writeVaultFile(
      vaultDir,
      "99-System/Graphify/Obsidian-Graph/.obsidian/graph.json",
      '{"nodes":1}\n',
    );
    const impOverview = writeVaultFile(vaultDir, "01-Projects/Important/overview.md", "# Protected Overview\n");
    const impHashBefore = sha256File(impOverview);
    writeVaultFile(vaultDir, "03-Resources/Ref.md", "# Ref\nPre-existing broken [[NoSuchNote]]\n");
    writeVaultFile(vaultDir, "00-Inbox/TargetNote.md", "# Target\n");
    writeVaultFile(vaultDir, "00-Inbox/Linker.md", "Valid link [[00-Inbox/TargetNote]]\n");
    const caseNote = writeVaultFile(vaultDir, "00-Inbox/CaseNote.md", "# Case Rename Check\n");
    const caseHash = sha256File(caseNote);
    writeVaultFile(outsideDir, "secret.md", "# Outside Vault\n");

    const snap = createReorgSnapshot(vaultDir, join(outsideDir, "snap.json"));
    assert.equal(snap.files[".obsidian/app.json"], undefined, "root .obsidian must be skipped");
    assert.ok(
      snap.files["99-System/Graphify/Obsidian-Graph/.obsidian/graph.json"],
      "nested .obsidian/graph.json must be captured in snapshot",
    );

    // 1. P0-1: Deleting 99-System/Graphify without moving nested .obsidian/graph.json MUST abort!
    const nestedDeleteAbort = applyGuardedReorg(vaultDir, {
      deletes: ["99-System/Graphify"],
    }, { apply: true });
    assert.equal(nestedDeleteAbort.aborted, true);
    assert.equal(nestedDeleteAbort.mutations_performed, 0);
    assert.ok(nestedDeleteAbort.verification.violations.some((v) => v.invariant === "unauthorized_deletion"));
    assert.equal(existsSync(nestedObs), true);

    // Moving nested .obsidian/graph.json allows deleting 99-System/Graphify cleanly
    const nestedMoveOk = verifyReorgPlan(vaultDir, {
      moves: [{
        from: "99-System/Graphify/Obsidian-Graph/.obsidian/graph.json",
        to: "04-Archives/Historical-Research/Graphify/Obsidian-Graph/.obsidian/graph.json",
        expected_sha256: sha256File(nestedObs),
      }],
      deletes: ["99-System/Graphify"],
    });
    assert.equal(nestedMoveOk.ok, true, JSON.stringify(nestedMoveOk.violations));

    // 2. P0-2 / HOLE-01: plan.creates overwriting existing file in 01-Projects/Important/ MUST abort with 0 mutations!
    const createsOverwriteAbort = applyGuardedReorg(vaultDir, {
      creates: [{ path: "01-Projects/Important/overview.md", content: "WIPED" }],
    }, { apply: true });
    assert.equal(createsOverwriteAbort.aborted, true);
    assert.equal(createsOverwriteAbort.mutations_performed, 0);
    assert.equal(sha256File(impOverview), impHashBefore);
    assert.ok(createsOverwriteAbort.verification.violations.some((v) => v.invariant === "spatial_memory_guard"));

    // Non-allowlisted creates file inside protected spatial zone MUST abort
    const createsSpatialAbort = verifyReorgPlan(vaultDir, {
      creates: [{ path: "01-Projects/Important/unapproved.md", content: "# Nope\n" }],
    });
    assert.equal(createsSpatialAbort.ok, false);
    assert.ok(createsSpatialAbort.violations.some((v) => v.invariant === "spatial_memory_guard"));

    // Duplicate moves.from MUST abort
    const dupFromAbort = verifyReorgPlan(vaultDir, {
      moves: [
        { from: "00-Inbox/CaseNote.md", to: "04-Archives/CaseNoteA.md" },
        { from: "00-Inbox/CaseNote.md", to: "04-Archives/CaseNoteB.md" },
      ],
    });
    assert.equal(dupFromAbort.ok, false);
    assert.ok(dupFromAbort.violations.some((v) => v.invariant === "sha256_conservation"));

    // Moving a non-frontmatter note to README.md outside 04-Archives MUST abort
    const moveToReadmeAbort = verifyReorgPlan(vaultDir, {
      moves: [{ from: "00-Inbox/CaseNote.md", to: "03-Resources/README.md" }],
    });
    assert.equal(moveToReadmeAbort.ok, false);
    assert.ok(moveToReadmeAbort.violations.some((v) => v.invariant === "readme_frontmatter"));

    // 3. P0-3: Symlink / NTFS junction escape inside Vault MUST abort with 0 mutations!
    const linkPath = join(vaultDir, "00-Inbox", "escaped-link");
    symlinkSync(outsideDir, linkPath, process.platform === "win32" ? "junction" : "dir");
    const symlinkAbort = applyGuardedReorg(vaultDir, {
      creates: [{ path: "00-Inbox/escaped-link/pwned.md", content: "escape" }],
    }, { apply: true });
    assert.equal(symlinkAbort.aborted, true);
    assert.equal(symlinkAbort.mutations_performed, 0);
    assert.ok(symlinkAbort.verification.violations.some((v) => v.invariant === "path_traversal"));
    assert.equal(existsSync(join(outsideDir, "pwned.md")), false);
    rmSync(linkPath, { recursive: true, force: true });

    // 4. P1-8 / HOLE-02: Net-zero broken-link swap (fixing 1 old broken link while breaking 1 valid link) MUST abort!
    const netZeroSwapAbort = applyGuardedReorg(vaultDir, {
      creates: [{ path: "00-Inbox/NoSuchNote.md", content: "# Fixes old broken link\n" }],
      moves: [{ from: "00-Inbox/TargetNote.md", to: "04-Archives/MovedTarget.md" }],
    }, { apply: true });
    assert.equal(netZeroSwapAbort.aborted, true);
    assert.equal(netZeroSwapAbort.mutations_performed, 0);
    assert.equal(netZeroSwapAbort.verification.baseline_broken_links, 1);
    assert.equal(netZeroSwapAbort.verification.simulated_broken_links, 1);
    assert.equal(netZeroSwapAbort.verification.newly_broken_links, 1);
    assert.ok(netZeroSwapAbort.verification.violations.some((v) => v.invariant === "broken_wikilinks"));
    assert.equal(existsSync(join(vaultDir, "00-Inbox/TargetNote.md")), true);

    // 5. P1-8: Windows case-only rename preserves file with 100% SHA-256 conservation!
    const caseRenameRes = applyGuardedReorg(vaultDir, {
      moves: [{ from: "00-Inbox/CaseNote.md", to: "00-Inbox/casenote.md", expected_sha256: caseHash }],
    }, { apply: true });
    assert.equal(caseRenameRes.ok, true, JSON.stringify(caseRenameRes));
    assert.equal(existsSync(join(vaultDir, "00-Inbox/casenote.md")), true);
    assert.equal(sha256File(join(vaultDir, "00-Inbox/casenote.md")), caseHash);
  } finally {
    cleanVault();
    cleanOutside();
  }
});

test("Wave 3 regressions: meta-loop preserves layers & clamps bloated/invalid dates, feedback window sees newest 500, zone:raw guard, and >2048B frontmatter + YAML comments", async () => {
  const { dir, engine, cleanup } = makeTempEngine();
  try {
    // 1. P1-4 / HOLE-03: preserve router/bridge/watchdog layers across digest & clamp malformed/6408B shadow dates
    const stateDir = join(dir, "state");
    const statePath = join(stateDir, "self-learning-state.json");
    writeSelfLearningState(engine.index, {
      stateDir,
      router: { bandits: 7, exploration: 0.08 },
      bridge: { breaker_open: false, calls: 42 },
      watchdog: { wal_bytes: 2048, idle: true },
      nowMs: Date.parse("2026-06-01T00:00:00.000Z"),
    });

    // Updating without passing router/bridge/watchdog (as cortex digest does) MUST preserve them!
    const preserved = writeSelfLearningState(engine.index, {
      stateDir,
      nowMs: Date.parse("2026-06-02T00:00:00.000Z"),
    });
    assert.deepEqual(preserved.state.layers.router, { bandits: 7, exploration: 0.08 });
    assert.deepEqual(preserved.state.layers.bridge, { breaker_open: false, calls: 42 });
    assert.deepEqual(preserved.state.layers.watchdog, { wal_bytes: 2048, idle: true });
    assert.ok(preserved.bytes <= SELF_LEARNING_STATE_MAX_BYTES);

    // Tamper state file with invalid / 6408-byte shadow_started_at & shadow_until -> MUST NOT throw RangeError & stays <= 2048 B!
    writeFileSync(
      statePath,
      JSON.stringify({
        shadow_started_at: "not-a-valid-iso-" + "X".repeat(6400),
        shadow_until: "also-invalid-" + "Y".repeat(6400),
        layers: { router: { ok: true }, bridge: {}, watchdog: {} },
      }),
      "utf8",
    );
    const repaired = writeSelfLearningState(engine.index, {
      stateDir,
      nowMs: Date.parse("2026-06-03T00:00:00.000Z"),
    });
    assert.ok(repaired.bytes <= SELF_LEARNING_STATE_MAX_BYTES, `expected <= 2048 B, got ${repaired.bytes}`);
    assert.equal(repaired.state.shadow_started_at, "2026-06-03T00:00:00.000Z");
    assert.equal(repaired.state.shadow_until, "2026-06-10T00:00:00.000Z");
    assert.deepEqual(repaired.state.layers.router, { ok: true });

    // 2. P1-6 / HOLE-04: listLearningFeedback with 510 dismisses + 20 fresh pins sees all 20 fresh pins!
    const t0 = Date.parse("2026-07-01T00:00:00.000Z");
    for (let i = 0; i < 510; i++) {
      engine.index.recordLearningFeedback({
        action: "dismiss",
        scope: "window-test",
        ts: new Date(t0 + i * 1000).toISOString(),
      });
    }
    for (let i = 0; i < 20; i++) {
      engine.index.recordLearningFeedback({
        action: "pin",
        scope: "window-test",
        ts: new Date(t0 + (510 + i) * 1000).toISOString(),
      });
    }
    const recentRows = engine.index.listLearningFeedback("window-test", 500);
    assert.equal(recentRows.length, 500);
    assert.equal(recentRows.filter((r) => r.action === "pin").length, 20);
    assert.ok(recentRows[0]!.ts <= recentRows[recentRows.length - 1]!.ts, "returned rows must be chronological");
    const calWindow = getCalibratedThresholds(engine.index, { scope: "window-test", nowMs: t0 + 530 * 1000 });
    assert.equal(calWindow.pins, 20);
    assert.equal(calWindow.gain, LEARNING_MAX_GAIN);

    // 3. P1-9: runRecursiveEnrichment excludes zone:organized / zone:archive / zone:system (tag & YAML) + clampGain cap
    assert.equal(clampGain(0.95, 0.95), LEARNING_MAX_GAIN);
    assert.equal(clampGain(-0.95, 0.95), -LEARNING_MAX_GAIN);

    const rawNote = engine.append({
      title: "Raw Inbox Note",
      content: "---\nzone: raw\n---\nstructural beam column rebar design blueprint",
      author_role: "self",
      source_platform: "local",
      tags: ["zone:raw"],
    });
    const orgTagNote = engine.append({
      title: "Organized Tag Note",
      content: "structural beam column rebar design blueprint",
      author_role: "self",
      source_platform: "local",
      tags: ["zone:organized"],
    });
    const archFmNote = engine.append({
      title: "Archive Frontmatter Note",
      content: "---\nzone: archive # archived\n---\nstructural beam column rebar design blueprint",
      author_role: "self",
      source_platform: "local",
    });
    const sysFmNote = engine.append({
      title: "System Frontmatter Note",
      content: "---\nzone: system\n---\nstructural beam column rebar design blueprint",
      author_role: "self",
      source_platform: "local",
    });

    const enrichReport = await runRecursiveEnrichment(engine.index, dir, {
      engramIds: [rawNote.engram_id, orgTagNote.engram_id, archFmNote.engram_id, sysFmNote.engram_id],
      rulesOnly: true,
    });
    assert.deepEqual(enrichReport.hop1_enriched, [rawNote.engram_id]);

    // 4. HOLE-05: Frontmatter > 2048 B AND YAML inline comments (`system_readme: true # auto`) -> 0 hits everywhere!
    const paddedFm = `---\ndescription: "${"A".repeat(2500)}"\nsystem_readme: true # auto\nindex: false # hidden\n---\n# Long Frontmatter README\nnebulaquartz unique sentinel token\n`;
    const inlineCommentFm = `---\nsystem_readme: true # auto\n---\n# Inline Comment README\nnebulaquartz inline sentinel token\n`;

    assert.equal(parseMarkdownExport(paddedFm, "README.md").length, 0);
    assert.equal(parseMarkdownExport(inlineCommentFm, "README.md").length, 0);

    const parser = new FrontmatterParser();
    assert.equal(parser.parse(paddedFm).isSystemReadme, true);
    assert.equal(parser.parse(paddedFm).isIndexExcluded, true);
    assert.equal(parser.parse(inlineCommentFm).isSystemReadme, true);

    const countBefore = engine.index.countPersonalEngrams();
    const paddedEng = engine.append({
      title: "Padded System README",
      content: paddedFm,
      author_role: "self",
      source_platform: "local",
    });
    const commentEng = engine.append({
      title: "Comment System README",
      content: inlineCommentFm,
      author_role: "self",
      source_platform: "local",
    });

    const qVec = new Float32Array([1, 0, 0, 0]);
    assert.equal(engine.index.upsertEngramVector(paddedEng.engram_id, "test-model", qVec), false);
    assert.equal(engine.index.upsertEngramVector(commentEng.engram_id, "test-model", qVec), false);
    assert.equal(engine.index.search({ query: "nebulaquartz" }).length, 0);
    assert.equal(engine.index.hybridSearchInt8("nebulaquartz", { modelId: "test-model", queryVector: qVec }).length, 0);
    assert.equal(engine.index.searchLayer("human", "nebulaquartz").length, 0);
    assert.equal(engine.index.countPersonalEngrams(), countBefore);
    const spine = engine.index.getSpineSnapshot(100, "all");
    assert.ok(!spine.nodes.some((n) => n.engram_id === paddedEng.engram_id || n.engram_id === commentEng.engram_id));
  } finally {
    cleanup();
  }
});

test("Wave 3 micro-patch regressions: HOLE-07 nested meta-loop round-trip & HOLE-08 nested delete junction + move/readmeWrites collision", () => {
  // 1. HOLE-07: Watchdog/Router nested objects & primitive arrays survive writeSelfLearningState round-trips <= 2048 B
  const { dir, engine, cleanup } = makeTempEngine();
  try {
    const stateDir = join(dir, "state");
    mkdirSync(stateDir, { recursive: true });
    const statePath = join(stateDir, "self-learning-state.json");
    const seededBridge = {
      breaker: {
        router: { state: "closed", failures: 0, cooldown_s: 30 },
        cortex: { state: "closed", failures: 1, cooldown_s: 60 },
      },
      healthy: true,
    };
    const seededWatchdog = {
      quiet_hours: [0, 1, 2, 3, 4, 5, 23],
      wal_bytes: 4096,
      idle_s: 120,
    };
    const seededRouter = {
      bandits: 6,
      exploration: 0.08,
      half_life_days: 10,
      bounds: [-0.2, 0.2],
      pins: 12,
      dismisses: 3,
      shadow_hits: 44,
      mode: "shadow-log",
    };

    writeFileSync(
      statePath,
      JSON.stringify({
        schema_version: "1.0.0",
        shadow_started_at: "2026-08-01T00:00:00.000Z",
        shadow_until: "2026-08-08T00:00:00.000Z",
        layers: {
          cortex: {},
          router: seededRouter,
          bridge: seededBridge,
          watchdog: seededWatchdog,
        },
      }),
      "utf8",
    );

    const res = writeSelfLearningState(engine.index, {
      stateDir,
      nowMs: Date.parse("2026-08-02T00:00:00.000Z"),
    });
    assert.ok(res.bytes <= SELF_LEARNING_STATE_MAX_BYTES, `expected <= 2048 B, got ${res.bytes}`);
    assert.deepEqual(res.state.layers.bridge, seededBridge);
    assert.deepEqual(res.state.layers.watchdog, seededWatchdog);
    assert.deepEqual(res.state.layers.router, seededRouter);
  } finally {
    cleanup();
  }

  // 2. HOLE-08: Deleting directory containing a nested NTFS junction/symlink MUST abort with 0 mutations
  //    AND move + readmeWrites colliding on the same README.md target MUST fail pre-flight!
  const { dir: vaultDir, cleanup: cleanVault } = makeTempDir("cortex-hole08-vault-");
  const { dir: outsideDir, cleanup: cleanOutside } = makeTempDir("cortex-hole08-outside-");
  try {
    const outsideSecret = writeVaultFile(outsideDir, "secret.md", "# Outside Secret\n");
    const holderDir = join(vaultDir, "00-Inbox", "junction-holder");
    mkdirSync(holderDir, { recursive: true });
    const nestedJunc = join(holderDir, "nested-junc");
    symlinkSync(outsideDir, nestedJunc, process.platform === "win32" ? "junction" : "dir");

    const juncAbort = applyGuardedReorg(vaultDir, {
      deletes: ["00-Inbox/junction-holder"],
    }, { apply: true });
    assert.equal(juncAbort.ok, false);
    assert.equal(juncAbort.applied, false);
    assert.equal(juncAbort.aborted, true);
    assert.equal(juncAbort.mutations_performed, 0);
    assert.ok(juncAbort.verification.violations.some((v) => v.invariant === "path_traversal"));
    assert.equal(existsSync(holderDir), true);
    assert.equal(existsSync(outsideSecret), true);
    rmSync(nestedJunc, { recursive: true, force: true });

    // Move + readmeWrites colliding on same destination README.md fails pre-flight cleanly
    writeVaultFile(
      vaultDir,
      "00-Inbox/draft-readme.md",
      "---\nsystem_readme: true\nindex: false\n---\n# Draft README\n",
    );
    const collisionVerify = verifyReorgPlan(vaultDir, {
      moves: [{ from: "00-Inbox/draft-readme.md", to: "03-Resources/README.md" }],
      readmeWrites: [{
        path: "03-Resources/README.md",
        content: "---\nsystem_readme: true\nindex: false\n---\n# Competing README\n",
      }],
    });
    assert.equal(collisionVerify.ok, false);
    assert.ok(collisionVerify.violations.some((v) => v.invariant === "spatial_memory_guard"));
  } finally {
    cleanVault();
    cleanOutside();
  }
});
