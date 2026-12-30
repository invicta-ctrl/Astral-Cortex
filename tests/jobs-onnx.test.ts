import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { CortexEngine } from "../src/engine.js";
import {
  cosineInt8,
  deterministicProject,
  l2Normalize,
  quantizeInt8,
  VectorDimensionMismatchError,
} from "../src/index/embeddings.js";
import { runGoldenEvalSuite } from "../src/ingest/eval-golden.js";
import {
  assertSafeModelDir,
  calibratePrediction,
  DEFAULT_JOB_ROUTING_CONFIG,
  detectLanguageBucket,
  embedBatchViaSubprocess,
  GLICLASS_MODEL_ID,
  GRANITE_MODEL_ID,
  hasModelArtifacts,
  invokeOnnxWorker,
  JobRunner,
  normalizeBatch,
  OneAtATimeLock,
  POTION_MODEL_ID,
  resolveModelDir,
  resolveSyncMetaPath,
  runRawOnnxViaSubprocess,
  tagBatch,
} from "../src/jobs/index.js";

function makeTempEngine(): { dir: string; engine: CortexEngine; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "cortex-jobs-test-"));
  const engine = new CortexEngine({
    homeDir: dir,
    dbPath: join(dir, "index", "cortex.sqlite"),
  });
  return {
    dir,
    engine,
    cleanup: () => {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Constructs a minimal valid ONNX protobuf graph with a single Identity node (float32 [1, 3]). */
function buildMinimalIdentityOnnx(): Uint8Array {
  const enc = (s: string) => Buffer.from(s, "utf8");
  const varint = (n: number) => {
    const out: number[] = [];
    let v = BigInt(n);
    while (v >= 0x80n) {
      out.push(Number((v & 0x7fn) | 0x80n));
      v >>= 7n;
    }
    out.push(Number(v));
    return Buffer.from(out);
  };
  const fieldBytes = (num: number, buf: Buffer) =>
    Buffer.concat([varint((num << 3) | 2), varint(buf.length), buf]);
  const fieldVarint = (num: number, val: number) =>
    Buffer.concat([varint((num << 3) | 0), varint(val)]);

  const dim = (d: number) => fieldBytes(1, fieldVarint(1, d));
  const tensorType = (elemType: number, dims: number[]) =>
    fieldBytes(1, Buffer.concat([fieldVarint(1, elemType), fieldBytes(2, Buffer.concat(dims.map(dim)))]));
  const valueInfo = (name: string, elemType: number, dims: number[]) =>
    Buffer.concat([fieldBytes(1, enc(name)), fieldBytes(2, tensorType(elemType, dims))]);

  const node = Buffer.concat([fieldBytes(1, enc("x")), fieldBytes(2, enc("y")), fieldBytes(4, enc("Identity"))]);
  const graph = Buffer.concat([
    fieldBytes(1, node),
    fieldBytes(2, enc("identity_graph")),
    fieldBytes(11, valueInfo("x", 1, [1, 3])),
    fieldBytes(12, valueInfo("y", 1, [1, 3])),
  ]);
  const opset = Buffer.concat([fieldBytes(1, enc("")), fieldVarint(2, 13)]);
  return Buffer.concat([fieldVarint(1, 7), fieldBytes(7, graph), fieldBytes(8, opset)]);
}

test("ephemeral subprocess executes real onnxruntime-node CPU-only Identity graph and exits cleanly", async () => {
  const modelBytes = buildMinimalIdentityOnnx();
  const input = [1.5, -2.25, 4.0];
  const res = await runRawOnnxViaSubprocess(modelBytes, input);
  assert.equal(res.ok, true);
  assert.equal(res.provider, "onnx-cpu");
  assert.deepEqual(res.raw_output, input);
  assert.deepEqual(res.session_options?.executionProviders, ["cpu"]);
  assert.equal(res.session_options?.intraOpNumThreads, 2);
  assert.equal(res.session_options?.interOpNumThreads, 1);
});

test("onnx-client strictly chunks batches at <= 50 items per ephemeral subprocess", async () => {
  const items = Array.from({ length: 120 }, (_, i) => `sample item number ${i} architecture decision`);
  const res = await embedBatchViaSubprocess(GRANITE_MODEL_ID, items, { mock: true, maxBatchSize: 50 });
  assert.equal(res.vectors.length, 120);
  assert.equal(res.dims, 384);
  assert.equal(res.provider, "mock-cpu");
  assert.equal(res.subprocesses_spawned, 3);
});

test("OneAtATime lock enforces single concurrency and recovers dead-PID stale lock", () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-lock-test-"));
  try {
    const lock = new OneAtATimeLock(dir);
    assert.equal(lock.tryAcquire("embed"), true);
    assert.equal(lock.tryAcquire("tag"), false);
    lock.release();
    assert.equal(existsSync(lock.lockPath), false);

    // Write a stale dead-PID lock and ensure recovery works
    writeFileSync(
      lock.lockPath,
      JSON.stringify({ pid: 999999999, job: "embed", started_at: "2020-01-01T00:00:00.000Z" }),
      "utf8",
    );
    assert.equal(lock.tryAcquire("normalize"), true);
    lock.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("JobRunner hot-reloads job-routing.json on mtimeMs change and honors agent slot & circuit breaker cooldown", async () => {
  const { dir, engine, cleanup } = makeTempEngine();
  try {
    const routingPath = join(dir, "job-routing.json");
    let fakeNow = 1_000_000;
    writeFileSync(routingPath, JSON.stringify(DEFAULT_JOB_ROUTING_CONFIG, null, 2), "utf8");

    const runner = new JobRunner(engine, {
      configPath: routingPath,
      nowFn: () => fakeNow,
    });

    engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      title: "Architecture decision",
      content: "We chose SQLite WAL with ephemeral ONNX CPU subprocess workers.",
      tags: ["architecture"],
    });

    // Force a simulated embed failure to trip the 10-min circuit breaker
    let calls = 0;
    const failRes = await runner.runJob("embed", {
      embedFn: async () => {
        calls++;
        throw new Error("simulated ONNX failure");
      },
    });
    assert.equal(failRes.status, "degraded_fallback");
    assert.equal(failRes.fallback_used, true);
    assert.equal(failRes.details.reason, "provider_error_circuit_opened");
    assert.equal(calls, 1);

    // Within 10-min cooldown: embedFn must NOT be called again
    fakeNow += 60_000;
    const cooledRes = await runner.runJob("embed", {
      embedFn: async () => {
        calls++;
        throw new Error("should not run during cooldown");
      },
    });
    assert.equal(cooledRes.status, "degraded_fallback");
    assert.equal(cooledRes.details.reason, "circuit_open");
    assert.equal(calls, 1);

    // After 10-min cooldown (600_000 ms): circuit resets and succeeds
    fakeNow += 600_000;
    const recovered = await runner.runJob("embed", {
      embedFn: async (_modelId, items) => ({
        dims: 384,
        provider: "mock-cpu",
        vectors: items.map((t) => quantizeInt8(deterministicProject(t, 384))),
      }),
    });
    assert.equal(recovered.status, "completed");
    assert.equal(recovered.details.embedded, 1);

    // Hot-reload job-routing.json to delegate tag -> agent:claude-1 and turn resume -> off
    const updated = structuredClone(DEFAULT_JOB_ROUTING_CONFIG);
    updated.jobs.tag.mode = "agent:claude-1";
    updated.jobs.resume.mode = "off";
    writeFileSync(routingPath, JSON.stringify(updated, null, 2), "utf8");
    const future = new Date(Date.now() + 5_000);
    utimesSync(routingPath, future, future);

    const tagRes = await runner.runJob("tag");
    assert.equal(tagRes.status, "delegated_agent");
    assert.equal(tagRes.details.agent_slot, "claude-1");

    const resumeRes = await runner.runJob("resume");
    assert.equal(resumeRes.status, "skipped_off");
  } finally {
    cleanup();
  }
});

test("engram_vectors enforces strict (engram_id, model_id) isolation, layer:tool exclusion, and no-NaN cosineInt8", () => {
  const { engine, cleanup } = makeTempEngine();
  try {
    const kept = engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      title: "Foundation rebar schedule",
      content: "Column footing spacing uses NSCP seismic detailing rules.",
      tags: ["structural"],
    });
    const tool = engine.append({
      author_role: "other",
      shelf: "saved",
      source_platform: "local",
      title: "[Tool: read_file]",
      content: "Raw stdout dump from filesystem tool",
      tags: ["layer:tool"],
    });

    // Insert 384-d Granite vector AND 512-d Potion vector into the exact same DB
    const vGranite = deterministicProject("NSCP seismic column footing rebar", 384);
    const vPotion = deterministicProject("NSCP seismic column footing rebar", 512);
    assert.equal(engine.index.upsertEngramVector(kept.engram_id, GRANITE_MODEL_ID, vGranite, kept.tags), true);
    assert.equal(engine.index.upsertEngramVector(kept.engram_id, POTION_MODEL_ID, vPotion, kept.tags), true);

    // layer:tool MUST be rejected and excluded from batch embed queue
    assert.equal(engine.index.upsertEngramVector(tool.engram_id, GRANITE_MODEL_ID, vGranite, tool.tags), false);
    assert.equal(engine.index.upsertEngramVector(tool.engram_id, GRANITE_MODEL_ID, vGranite), false);
    assert.deepEqual(
      engine.index.listUnembeddedEngrams(GRANITE_MODEL_ID, 20).map((r) => r.engram_id),
      [],
    );

    // Strict dimension mismatch error & zero-norm safety (never NaN)
    const qA = quantizeInt8(new Float32Array([1, 2, 3]));
    const qB = quantizeInt8(new Float32Array([1, 2, 3, 4]));
    assert.throws(() => cosineInt8(qA.quant, qA.scale, qB.quant, qB.scale), VectorDimensionMismatchError);
    const qZero = quantizeInt8(new Float32Array([0, 0, 0]));
    assert.equal(cosineInt8(qZero.quant, qZero.scale, qA.quant, qA.scale), 0);

    // Hybrid search strictly queries Granite 384-d space and never touches Potion 512-d
    const semanticOnly = engine.index.hybridSearchInt8("unrelatedtokenxyz", {
      modelId: GRANITE_MODEL_ID,
      queryVector: l2Normalize(vGranite),
      mode: "hybrid",
      limit: 5,
    });
    assert.equal(semanticOnly.length, 1);
    assert.equal(semanticOnly[0]!.engram_id, kept.engram_id);
    assert.ok(Number.isFinite(semanticOnly[0]!.score));

    // mode: "off" falls back strictly to FTS5
    const ftsOff = engine.index.hybridSearchInt8("unrelatedtokenxyz", {
      modelId: GRANITE_MODEL_ID,
      queryVector: l2Normalize(vGranite),
      mode: "off",
      limit: 5,
    });
    assert.equal(ftsOff.length, 0);
  } finally {
    cleanup();
  }
});

test("detectLanguageBucket, Taglish routing guard, margin calibration gate, and 4-wall epistemic integrity", async () => {
  const { dir, engine, cleanup } = makeTempEngine();
  try {
    assert.equal(detectLanguageBucket("We finalized the SQLite WAL schema architecture yesterday."), "en");
    assert.equal(detectLanguageBucket("Yung foundation footing natin kailangan ng extra rebar kasi malambot yung lupa."), "tl-mixed");

    // Margin calibration gate
    const clear = calibratePrediction({ decision: 0.85, project: 0.40 });
    assert.equal(clear.abstained, false);
    assert.equal(clear.label, "decision");
    assert.equal(clear.margin, 0.45);

    const lowTop1 = calibratePrediction({ decision: 0.60, project: 0.20 });
    assert.equal(lowTop1.abstained, true);
    assert.equal(lowTop1.label, "abstain");

    const tightMargin = calibratePrediction({ decision: 0.72, project: 0.62 });
    assert.equal(tightMargin.abstained, true);
    assert.equal(tightMargin.label, "abstain");

    // Taglish MUST NEVER route to gliclass-edge-v3.0
    const tlPreds = await tagBatch(
      ["Kailangan natin ng decision para sa final beam rebar design sa site"],
      { mode: "hybrid", mock: true },
    );
    assert.equal(tlPreds[0]!.language_bucket, "tl-mixed");
    assert.equal(tlPreds[0]!.routed_to_gliclass, false);
    assert.notEqual(tlPreds[0]!.model_id, GLICLASS_MODEL_ID);

    // 4-wall epistemic separation: engrams_self.ndjson bytes & hash chain untouched
    engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      title: "Drainage architecture decision",
      content: "We decided and approved the final concrete drainage design specification for the road.",
      tags: ["civil"],
    });
    engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      title: "Ambiguous note",
      content: "maybe later ok",
      tags: [],
    });

    const selfLedgerPath = join(dir, "ledger", "engrams_self.ndjson");
    const beforeBytes = readFileSync(selfLedgerPath);
    const beforeHash = createHash("sha256").update(beforeBytes).digest("hex");

    const report = await normalizeBatch(engine.index, dir, { mode: "rules", limit: 10 });
    assert.equal(report.processed, 2);
    assert.ok(report.abstained >= 1);
    assert.equal(existsSync(resolveSyncMetaPath(dir)), true);

    const afterBytes = readFileSync(selfLedgerPath);
    const afterHash = createHash("sha256").update(afterBytes).digest("hex");
    assert.equal(afterHash, beforeHash);
    assert.equal(engine.verifyChains().every((r) => r.valid), true);

    const storedMeta = engine.index.listSyncMeta(10);
    assert.equal(storedMeta.length, 2);
  } finally {
    cleanup();
  }
});

test("runGoldenEvalSuite computes FTS5 vs hybrid int8 Recall@5 and MRR cleanly without touching live state", async () => {
  const report = await runGoldenEvalSuite(
    {
      schema_version: "1.0.0",
      corpus: [
        {
          id: "doc_1",
          title: "NSCP Seismic Beam Detailing",
          content: "Use ductile moment frame hoops and splice zones for concrete beams and columns.",
          tags: ["structural"],
          author_role: "self",
          shelf: "kept",
          language: "en",
        },
        {
          id: "doc_2",
          title: "Taglish Event Safety Plan",
          content: "Kailangan ng crowd barricade at clear fire exit ingress egress para sa event safety marshals.",
          tags: ["event-safety"],
          author_role: "self",
          shelf: "kept",
          language: "tl-mixed",
        },
        {
          id: "doc_3",
          title: "SQLite WAL Tuning",
          content: "Enable synchronous NORMAL, mmap_size, and PASSIVE wal_checkpoint for local-first throughput.",
          tags: ["software"],
          author_role: "self",
          shelf: "kept",
          language: "en",
        },
      ],
      queries: [
        {
          id: "q1",
          language: "en",
          domain: "structural-engineering",
          query: "concrete beams seismic hoops",
          relevant_ids: ["doc_1"],
        },
        {
          id: "q2",
          language: "tl-mixed",
          domain: "event-safety",
          query: "barricade fire exit marshals event safety",
          relevant_ids: ["doc_2"],
        },
      ],
    },
    { mock: true },
  );

  assert.equal(report.corpus_size, 3);
  assert.equal(report.query_count, 2);
  assert.equal(report.embedder_mode, "mock-cpu");
  assert.equal(report.fts5_only.recall_at_5, 1);
  assert.equal(report.hybrid_int8.recall_at_5, 1);
  assert.equal(report.per_query.length, 2);
  assert.equal(typeof report.delta.mrr, "number");
  assert.equal(typeof report.fts5_only.by_language.en.recall_at_5, "number");
  assert.equal(typeof report.hybrid_int8.by_language.tl_mixed.mrr, "number");
});

test("Gate Patch: subtle Taglish detection, cloud stand-down, path traversal guard, skip_tags & lock ownership", async () => {
  const { dir, engine, cleanup } = makeTempEngine();
  try {
    // H4: Subtle Taglish phrases -> tl-mixed; pure English -> en
    for (const tl of [
      "Okay lang",
      "Salamat po",
      "Nakita ko",
      "Paki-review ito bukas",
      "Sobrang init today",
      "Tara kain muna",
    ]) {
      assert.equal(detectLanguageBucket(tl), "tl-mixed", `expected tl-mixed for "${tl}"`);
    }
    for (const en of [
      "check this out",
      "plan next week",
      "programming lang benchmark",
      "deploy sqlite worker",
    ]) {
      assert.equal(detectLanguageBucket(en), "en", `expected en for "${en}"`);
    }

    // P1-4: Path traversal & unpinned model_id rejection
    assert.throws(() => resolveModelDir("../evil", dir));
    assert.throws(() => resolveModelDir("unpinned-model-x", dir));
    assert.throws(() => assertSafeModelDir(GRANITE_MODEL_ID, join(dir, "wrong-leaf"), dir));
    await assert.rejects(() =>
      invokeOnnxWorker({
        op: "embed",
        model_id: "../escape",
        model_dir: join(dir, "escape"),
        items: ["hi"],
      }),
    );

    // H5: OneAtATimeLock.release() refuses to unlink another PID's lock
    const lock = new OneAtATimeLock(dir);
    mkdirSync(dirname(lock.lockPath), { recursive: true });
    writeFileSync(
      lock.lockPath,
      JSON.stringify({ pid: process.pid + 123456, job: "other", started_at: new Date().toISOString() }),
      "utf8",
    );
    lock.release();
    assert.equal(existsSync(lock.lockPath), true);
    rmSync(lock.lockPath, { force: true });

    // P1-2 + P1-3: cloud mode never runs local ONNX; skip_tags always unions with layer:tool; calibration & tag persistence
    const routingPath = join(dir, "job-routing.json");
    const cfg = structuredClone(DEFAULT_JOB_ROUTING_CONFIG);
    cfg.onnx_runtime = {
      provider: "cpu",
      gpu_allowed: false,
      intra_op_num_threads: 2,
      inter_op_num_threads: 1,
      subprocess_only: true,
    };
    cfg.calibration = { min_top1: 0.65, min_margin: 0.15, abstain_label: "abstain" };
    cfg.jobs.embed.mode = "cloud";
    cfg.jobs.embed.skip_tags = ["skip:noise"]; // must still block layer:tool
    cfg.jobs.tag.mode = "rules";
    writeFileSync(routingPath, JSON.stringify(cfg, null, 2), "utf8");

    const runner = new JobRunner(engine, { configPath: routingPath });
    const cloudRes = await runner.runJob("embed");
    assert.equal(cloudRes.status, "delegated");
    assert.equal(cloudRes.mode_effective, "cloud");
    assert.equal(cloudRes.fallback_used, false);

    // H2 + H3: case-insensitive layer:tool, invalid scale guard, indexEngram purge, and corrupt BLOB skip in hybridSearchInt8
    const kept = engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      title: "Exact unique token alpha999",
      content: "We finalized the beam splice decision and approved it.",
      project_slug: "My Project!!",
      tags: ["structural"],
    });
    const upperTool = engine.append({
      author_role: "other",
      shelf: "saved",
      source_platform: "local",
      title: "Tool output",
      content: "stdout dump",
      tags: ["LAYER:TOOL"],
    });
    const noiseDoc = engine.append({
      author_role: "self",
      shelf: "saved",
      source_platform: "manual",
      title: "Noise",
      content: "ignored",
      tags: ["skip:noise"],
    });
    const vec384 = deterministicProject("beam splice decision", 384);
    assert.equal(engine.index.upsertEngramVector(upperTool.engram_id, GRANITE_MODEL_ID, vec384), false);
    assert.equal(
      engine.index.upsertEngramVector(kept.engram_id, GRANITE_MODEL_ID, { quant: new Int8Array(384), scale: Number.NaN }),
      false,
    );
    assert.equal(
      engine.index.upsertEngramVector(kept.engram_id, GRANITE_MODEL_ID, { quant: new Int8Array(384), scale: -1 }),
      false,
    );
    assert.deepEqual(
      engine.index.listUnembeddedEngrams(GRANITE_MODEL_ID, 20, ["skip:noise"]).map((r) => r.engram_id),
      [kept.engram_id],
    );
    assert.ok(noiseDoc.engram_id);

    // Store a real vector, then re-index as private -> stale vector MUST be purged
    assert.equal(engine.index.upsertEngramVector(kept.engram_id, GRANITE_MODEL_ID, vec384), true);
    assert.equal(engine.index.getEngramVectors(GRANITE_MODEL_ID).length, 1);

    // RRF test: unembedded #1 exact FTS5 match stays #1 over unrelated embedded doc
    const other = engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      title: "Completely unrelated mango recipe",
      content: "Sweet tropical fruit dessert.",
      tags: [],
    });
    const otherVec = deterministicProject("sweet tropical mango fruit", 384);
    engine.index.upsertEngramVector(other.engram_id, GRANITE_MODEL_ID, otherVec);
    const rrfHits = engine.index.hybridSearchInt8("alpha999", {
      modelId: GRANITE_MODEL_ID,
      queryVector: deterministicProject("alpha999 beam splice", 384),
      mode: "hybrid",
      minVectorCosine: 0.35,
      limit: 5,
    });
    assert.equal(rrfHits[0]!.engram_id, kept.engram_id);

    // Tag job persists sync_meta with sanitized project_slug
    const secretSlug = engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      title: "Secret slug check",
      content: "We finalized and approved this architecture decision.",
      project_slug: ["sk", "proj", "1234567890abcdefghijklmnop"].join("-"),
      tags: [],
    });
    const tagRes = await runner.runJob("tag");
    assert.equal(tagRes.status, "completed");
    assert.ok(tagRes.details.sync_meta_path);
    const meta = engine.index.getSyncMeta(kept.engram_id);
    assert.ok(meta);
    assert.equal(meta.project_slug, "my-project");
    // H6: secret-laden project_slug MUST be dropped to null (never leaked or turned into redacted-*)
    const secretMeta = engine.index.getSyncMeta(secretSlug.engram_id);
    assert.ok(secretMeta);
    assert.equal(secretMeta.project_slug, null);
    const rawSyncMeta = readFileSync(String(tagRes.details.sync_meta_path), "utf8");
    assert.equal(rawSyncMeta.includes(["sk", "proj", "1234567890"].join("-")), false);

    // Re-indexing as private purges vector + sync_meta immediately
    engine.index.indexEngram({ ...kept, private: true });
    assert.equal(engine.index.getEngramVectors(GRANITE_MODEL_ID).some((v) => v.engram_id === kept.engram_id), false);
    assert.equal(engine.index.getSyncMeta(kept.engram_id), null);
  } finally {
    cleanup();
  }
});

test("real Granite 97M int8 sot_eot + zeroOutDims:[351] avoids collapse and classifies Taglish cleanly", async (t) => {
  if (!hasModelArtifacts(GRANITE_MODEL_ID)) {
    t.skip("Granite 97M weights not installed locally");
    return;
  }
  const res = await embedBatchViaSubprocess(
    GRANITE_MODEL_ID,
    [
      "earthquake resistant reinforced concrete frame",
      "NSCP seismic beam detailing ductile concrete columns",
      "yummy mango ice cream dessert recipe",
    ],
    { mock: false },
  );
  assert.equal(res.provider, "onnx-cpu");
  assert.equal(res.dims, 384);
  const simSame = cosineInt8(res.vectors[0]!.quant, res.vectors[0]!.scale, res.vectors[1]!.quant, res.vectors[1]!.scale);
  const simDiff = cosineInt8(res.vectors[0]!.quant, res.vectors[0]!.scale, res.vectors[2]!.quant, res.vectors[2]!.scale);
  assert.ok(simSame - simDiff >= 0.08, `expected spread >= 0.08, got same=${simSame.toFixed(4)} diff=${simDiff.toFixed(4)}`);

  const clearSamples = [
    "Kailangan ng crowd barricade at clear fire exit ingress egress para sa event safety marshals",
    "Paano natin i-compute yung seismic drift limit ng beam at column sa NSCP?",
    "Napagdesisyunan namin na ayusin ang kalsada at semento para sa drainage project",
    "Kailangan ko ng checklist para sa vendor lead time at invoice check",
    "Yung architecture ng SQLite WAL pipeline natin ay kailangan ng clear module boundary",
  ];
  const ambigSamples = [
    "ayos na ito",
    "Okay lang",
    "maybe later ok",
    "asdfghjkl",
    "???",
    "",
  ];
  const tagged = await tagBatch([...clearSamples, ...ambigSamples], { mode: "hybrid", mock: false });
  for (let i = 0; i < clearSamples.length; i++) {
    const p = tagged[i]!;
    assert.equal(p.language_bucket, "tl-mixed", `sample ${i} should be tl-mixed`);
    assert.equal(p.routed_to_gliclass, false, `sample ${i} must never route to gliclass`);
    assert.ok(p.intent !== "abstain" || p.domain !== null, `sample ${i} should yield intent or domain: ${JSON.stringify(p)}`);
  }
  for (let i = clearSamples.length; i < tagged.length; i++) {
    const p = tagged[i]!;
    assert.equal(p.abstained, true, `ambiguous sample "${ambigSamples[i - clearSamples.length]}" must abstain: ${JSON.stringify(p)}`);
    assert.equal(p.intent, "abstain");
    assert.equal(p.domain, null);
  }
});
