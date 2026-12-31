import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { CortexEngine } from "../src/engine.js";
import { sweepArtifactsDir } from "../src/ingest/adapters/index.js";

function withTempEngine(fn: (engine: CortexEngine, dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "cortex-core-v2-"));
  const engine = new CortexEngine({
    homeDir: join(dir, "home"),
    dbPath: join(dir, "index", "cortex.sqlite"),
  });
  try {
    fn(engine, dir);
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("Core v2: SQLite PRAGMAs, composite indexes, batched ingestSession & LRU search cache invalidation", () => {
  withTempEngine((engine) => {
    const p = engine.index.getPragmaSnapshot();
    assert.equal(String(p.journal_mode).toLowerCase(), "wal");
    assert.equal(Number(p.synchronous), 1); // NORMAL
    assert.equal(Number(p.temp_store), 2); // MEMORY
    assert.equal(Number(p.cache_size), -64000);
    assert.equal(Number(p.wal_autocheckpoint), 1000);
    assert.equal(Number(p.busy_timeout), 5000);
    assert.equal(engine.index.quickCheck().ok, true);

    // 100-turn batched transaction benchmark
    const turns = Array.from({ length: 100 }, (_, i) => ({
      turn_index: i,
      author_role: (i % 2 === 0 ? "self" : "ai") as "self" | "ai",
      content: `Batch performance turn ${i} discussing sqlite wal mmap_size caching optimization`,
      occurred_at: new Date(Date.now() + i * 1000).toISOString(),
    }));
    // Ten records saved one by one, in the same run: what a save costs on this PC as busy as it is now.
    const b0 = performance.now();
    for (let i = 0; i < 10; i++) {
      engine.append({ author_role: "ai", shelf: "kept", source_platform: "local", title: `Baseline ${i}`, content: `Baseline record ${i} about nothing that is searched for later on`, project_slug: "baseline" });
    }
    const tenSaves = performance.now() - b0;

    const t0 = performance.now();
    const res = engine.ingestSession({
      session_id: "bench-100",
      source_app: "claude-code",
      project_slug: "astral",
      turns,
    });
    const batchMs = performance.now() - t0;
    assert.equal(res.ingested_ids.length, 100);
    // A batch of a hundred must cost no more a record than four saves one by one.
    const limit = Math.max(5000, 40 * tenSaves);
    assert.ok(batchMs < limit, `100-turn batch should be under ${limit.toFixed(0)}ms, got ${batchMs.toFixed(1)}ms`);

    // Search cache populates and invalidates on write
    const s0 = performance.now();
    const hits1 = engine.index.search({ query: "mmap_size caching", limit: 10 });
    const coldMs = performance.now() - s0;
    assert.ok(hits1.length > 0);
    assert.equal(engine.index.getCacheStats().search_cache_entries, 1);

    const s1 = performance.now();
    const hits2 = engine.index.search({ query: "mmap_size caching", limit: 10 });
    const warmMs = performance.now() - s1;
    assert.equal(hits2.length, hits1.length);

    // New write invalidates cache immediately
    engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "local",
      source_app: "test",
      title: "Cache invalidator",
      content: "Unique token cachebreak9988 mmap_size caching",
      project_slug: "astral",
      tags: ["test"],
    });
    assert.equal(engine.index.getCacheStats().search_cache_entries, 0);
    const hits3 = engine.index.search({ query: "cachebreak9988", limit: 5 });
    assert.equal(hits3.length, 1);
    console.error(`[bench] 100-turn batch=${batchMs.toFixed(1)}ms | search cold=${coldMs.toFixed(2)}ms warm=${warmMs.toFixed(2)}ms`);
  });
});

test("Core v2: artifact_register (<1 KB pointer dedupe, zero binary bloat) & sweepArtifactsDir", () => {
  withTempEngine((engine, dir) => {
    const r1 = engine.registerArtifact({
      project_slug: "astral",
      artifact_type: "spec",
      location: "docs/architecture.md",
      summary: "Architecture overview with secret sk-ant-1234567890abcdef1234567890",
      sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      meta: { headings: ["Overview", "Security"] },
    });
    assert.equal(r1.deduplicated, false);
    assert.ok(r1.bytes < 1024, `Artifact card must be < 1 KB, got ${r1.bytes}`);

    // Identical sha256 deduplicates cleanly
    const r2 = engine.registerArtifact({
      project_slug: "astral",
      artifact_type: "spec",
      location: "docs/architecture.md",
      summary: "Architecture overview",
      sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });
    assert.equal(r2.deduplicated, true);
    assert.equal(r2.engram_id, r1.engram_id);

    // Verify secret was scrubbed from pointer card
    const arts = engine.index.listArtifacts("astral", 10);
    assert.equal(arts.length, 1);
    assert.ok(!arts[0]!.content.includes("sk-ant-1234567890"));

    // Sweep ai-sessions/artifacts/ with a markdown doc and a tiny 1x1 PNG header
    const artDir = join(dir, "ai-sessions", "artifacts", "demo");
    mkdirSync(artDir, { recursive: true });
    writeFileSync(join(artDir, "plan.md"), "# Demo Plan\n## Phase 1\nDetails here\n", "utf8");
    const pngHeader = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x02, 0x80, 0x00, 0x00, 0x01, 0xe0, // 640x480
    ]);
    writeFileSync(join(artDir, "diagram.png"), pngHeader);
    const store = { version: 1 as const, cursors: {} };
    const indexed = sweepArtifactsDir(engine, join(dir, "ai-sessions", "artifacts"), store, false);
    assert.equal(indexed, 2);
    const demoArts = engine.index.listArtifacts("demo", 10);
    assert.equal(demoArts.length, 2);
    assert.ok(demoArts.some((a) => a.content.includes("640x480")));
    assert.ok(demoArts.some((a) => a.content.includes("Demo Plan")));
  });
});

test("Core v2: MCPFS virtual resources (projects, handoff, artifacts, digests/summary, bus/inbox)", () => {
  withTempEngine((engine, dir) => {
    const prevEnv = process.env.ASTRAL_AI_SESSIONS_DIR;
    const aiDir = join(dir, "ai-sessions");
    mkdirSync(join(aiDir, "handoffs"), { recursive: true });
    mkdirSync(join(aiDir, "digests"), { recursive: true });
    writeFileSync(join(aiDir, "handoffs", "astral.md"), "# Astral Handoff\nStatus: green\n", "utf8");
    writeFileSync(join(aiDir, "digests", "project-activity.md"), "# Project Activity\n- astral: 10\n", "utf8");
    process.env.ASTRAL_AI_SESSIONS_DIR = aiDir;
    try {
      engine.registerArtifact({
        project_slug: "astral",
        artifact_type: "doc",
        location: "README.md",
        summary: "Main repo readme",
      });
      const ctx = { client_id: "test-agent", tier: "write" as const };
      const projects = engine.policy.readResource(ctx, "cortex://projects");
      assert.equal(projects.ok, true);
      assert.ok(projects.data!.text.includes("astral"));

      const handoff = engine.policy.readResource(ctx, "cortex://project/astral/handoff");
      assert.equal(handoff.ok, true);
      assert.ok(handoff.data!.text.includes("Astral Handoff"));

      const artifacts = engine.policy.readResource(ctx, "cortex://project/astral/artifacts");
      assert.equal(artifacts.ok, true);
      assert.ok(artifacts.data!.text.includes("README.md"));

      const digest = engine.policy.readResource(ctx, "cortex://digests/summary");
      assert.equal(digest.ok, true);
      assert.ok(digest.data!.text.includes("Project Activity"));

      const inbox = engine.policy.readResource(ctx, "cortex://bus/inbox");
      assert.equal(inbox.ok, true);
      assert.ok(inbox.data!.text.includes('"messages"'));
    } finally {
      if (prevEnv === undefined) delete process.env.ASTRAL_AI_SESSIONS_DIR;
      else process.env.ASTRAL_AI_SESSIONS_DIR = prevEnv;
    }
  });
});
