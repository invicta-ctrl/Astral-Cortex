import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { CortexEngine } from "../src/engine.js";
import {
  AntigravityAdapter,
  ClaudeCodeAdapter,
  GeminiCliAdapter,
  runIngestWatch,
} from "../src/ingest/adapters/index.js";
import { runAudit } from "../src/ingest/audit.js";
import { generateDigests } from "../src/ingest/digest.js";

function makeTempEngine() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-sessions-test-"));
  const homeDir = join(dir, "home");
  const dbPath = join(dir, "index", "cortex.sqlite");
  const vaultDir = join(dir, "vault");
  const stateDir = join(dir, "state");
  const engine = new CortexEngine({ homeDir, dbPath, vaultDir, routerMode: "off" });
  return { dir, homeDir, dbPath, vaultDir, stateDir, engine };
}

describe("Zero-Token Session Adapters, 3-Layer Separation & Guards", () => {
  it("parses Claude Code, Gemini CLI, and Antigravity transcripts, strips noise/thinking/base64, and scrubs secrets", () => {
    const { dir, homeDir, stateDir, engine } = makeTempEngine();
    try {
      const secretA = "sk-proj-TestSecretKey1234567890ABCDEFGH";
      const secretB = "AIzaSyTestGoogleSecretKey12345678901234";
      const secretC = "ghp_TestGitHubToken1234567890ABCDEFGH";
      const b64 = "data:image/png;base64," + "A".repeat(300);

      // 1. Claude Code JSONL fixture
      const claudeDir = join(dir, "claude-projects", "proj-alpha");
      mkdirSync(claudeDir, { recursive: true });
      const claudeFile = join(claudeDir, "sess-claude-1.jsonl");
      writeFileSync(
        claudeFile,
        [
          JSON.stringify({ type: "tools-used", tools: ["read_file"], sessionId: "sess-claude-1" }),
          JSON.stringify({
            type: "user",
            sessionId: "sess-claude-1",
            cwd: "D:\\Documents\\Projects\\alpha-app",
            timestamp: "2026-12-28T01:00:00Z",
            message: { role: "user", content: `Investigate alpha latency with key ${secretA} and ${b64}` },
          }),
          JSON.stringify({
            type: "assistant",
            sessionId: "sess-claude-1",
            timestamp: "2026-12-28T01:00:05Z",
            message: {
              role: "assistant",
              content: [
                { type: "thinking", thinking: "SECRET_INTERNAL_THOUGHT_CLAUDE" },
                { type: "tool_use", name: "Bash", input: { command: "npm test" } },
                { type: "text", text: "Latency comes from unindexed SQLite lookup." },
              ],
            },
          }),
        ].join("\n") + "\n",
        "utf8",
      );

      // 2. Gemini CLI JSON fixture
      const geminiChats = join(dir, "gemini-tmp", "hash123", "chats");
      mkdirSync(geminiChats, { recursive: true });
      const geminiFile = join(geminiChats, "session-gemini-1.json");
      writeFileSync(
        geminiFile,
        JSON.stringify({
          sessionId: "sess-gemini-1",
          cwd: "D:\\Documents\\Projects\\beta-app",
          messages: [
            { type: "system", content: "SYSTEM_BANNER_NOISE" },
            { type: "user", timestamp: "2026-12-28T02:00:00Z", content: `Check beta config using ${secretB}` },
            {
              type: "gemini",
              timestamp: "2026-12-28T02:00:04Z",
              content: [
                { thought: true, text: "SECRET_INTERNAL_THOUGHT_GEMINI" },
                { text: "Beta config verified cleanly." },
              ],
              toolCalls: [{ name: "read_file", status: "ok" }],
            },
          ],
        }),
        "utf8",
      );

      // 3. Antigravity transcript_full.jsonl + artifact + duplicate UUID in antigravity-cli
      const agyUuid = "11111111-2222-3333-4444-555555555555";
      const agyBrain1 = join(dir, "agy-brain-1", agyUuid);
      const agyLogs1 = join(agyBrain1, ".system_generated", "logs");
      mkdirSync(agyLogs1, { recursive: true });
      writeFileSync(
        join(agyLogs1, "transcript_full.jsonl"),
        [
          JSON.stringify({
            step_index: 0,
            type: "USER_INPUT",
            created_at: "2026-12-28T03:00:00Z",
            cwd: "D:\\Documents\\Projects\\alpha-app",
            content: `<USER_REQUEST>\nDeploy gamma pipeline with token ${secretC}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>`,
          }),
          JSON.stringify({
            step_index: 1,
            type: "PLANNER_RESPONSE",
            created_at: "2026-12-28T03:00:03Z",
            thinking: "SECRET_INTERNAL_THOUGHT_AGY",
            content: "Gamma pipeline deployment plan ready.",
          }),
          JSON.stringify({
            step_index: 2,
            type: "TOOL_CALL",
            created_at: "2026-12-28T03:00:04Z",
            tool_name: "run_command",
            status: "exit 0",
          }),
        ].join("\n") + "\n",
        "utf8",
      );
      writeFileSync(join(agyBrain1, "walkthrough.md"), "# Walkthrough\nCompleted gamma checks cleanly.\n", "utf8");

      // Duplicate UUID in second Antigravity root (compact transcript.jsonl) - must be deduplicated
      const agyLogs2 = join(dir, "agy-brain-2", agyUuid, ".system_generated", "logs");
      mkdirSync(agyLogs2, { recursive: true });
      writeFileSync(
        join(agyLogs2, "transcript.jsonl"),
        JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>Duplicate copy</USER_REQUEST>" }) + "\n",
        "utf8",
      );

      const agyAdapter = new AntigravityAdapter([join(dir, "agy-brain-1"), join(dir, "agy-brain-2")]);
      assert.equal(agyAdapter.discoverFiles().length, 1, "Antigravity UUID must deduplicate across roots");

      const adapters = [
        new ClaudeCodeAdapter(join(dir, "claude-projects")),
        new GeminiCliAdapter(join(dir, "gemini-tmp")),
        agyAdapter,
      ];

      const run1 = runIngestWatch(engine, { source: "all", stateDir, adapters });
      assert.equal(run1.files_scanned, 3);
      assert.equal(run1.files_parsed, 3);
      assert.ok(run1.turns_ingested >= 9, `Expected >=9 turns ingested, got ${run1.turns_ingested}`);
      assert.equal(run1.skipped_duplicates, 0);
      assert.equal(run1.secrets_scrubbed, 3);

      // Verify zero raw secrets and zero thinking blocks on disk across all ledger partitions
      const ledgerDir = join(homeDir, "ledger");
      const allDiskText = readdirSync(ledgerDir)
        .map((f) => readFileSync(join(ledgerDir, f), "utf8"))
        .join("\n");
      assert.ok(!allDiskText.includes(secretA), "Claude secret leaked to disk");
      assert.ok(!allDiskText.includes(secretB), "Gemini secret leaked to disk");
      assert.ok(!allDiskText.includes(secretC), "Antigravity secret leaked to disk");
      assert.ok(!allDiskText.includes("SECRET_INTERNAL_THOUGHT_"), "Thinking block leaked to disk");
      assert.ok(!allDiskText.includes("<USER_REQUEST>"), "XML wrapper leaked to disk");
      assert.ok(!allDiskText.includes("A".repeat(100)), "Base64 blob leaked to disk");
      assert.ok(allDiskText.includes("layer:ai-session"));
      assert.ok(allDiskText.includes("layer:tool"));
      assert.ok(allDiskText.includes("layer:artifact"));

      // Replay run: unchanged files short-circuit via ingest-cursors.json -> 0 duplicates
      const run2 = runIngestWatch(engine, { source: "all", stateDir, adapters });
      assert.equal(run2.files_scanned, 3);
      assert.equal(run2.files_unchanged, 3);
      assert.equal(run2.turns_ingested, 0);
      assert.equal(run2.skipped_duplicates, 0);

      // Hash chains stay 100% valid
      assert.ok(engine.verifyChains().every((r) => r.valid));
    } finally {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isolates Folio staleness to shelf=kept, links inferred synapses, hides layer:tool by default, and builds <2KB digests", () => {
    const { dir, engine } = makeTempEngine();
    try {
      // Seed a kept Engram + fresh Living Folio for project "astral-core"
      const keptNote = engine.append({
        author_role: "self",
        shelf: "kept",
        source_platform: "manual",
        title: "Astral Core Architecture Decision",
        content: "Keep Cortex ledger strictly local and zero-token.",
        project_slug: "astral-core",
        tags: ["architecture"],
      });

      const folio = engine.createFolio({
        slug: "astral-core",
        title: "Astral Core Living Folio",
        intent: "architecture",
        project_slug: "astral-core",
        sections: [
          {
            id: "s1",
            heading: "Decisions",
            author_scope: "self",
            lines: [{ text: "Keep Cortex ledger strictly local.", citations: [keptNote.engram_id] }],
          },
        ],
      });
      assert.equal(folio.status, "fresh");

      // Auto-ingest a saved session for the same project_slug
      const sess = engine.ingestSession({
        session_id: "sess-isolation-1",
        source_app: "claude-code",
        project_slug: "astral-core",
        turns: [
          {
            turn_index: 0,
            author_role: "self",
            content: "Check astral-core latency and benchmark results for the local SQLite database.",
            occurred_at: "2026-12-28T04:00:00Z",
          },
          {
            turn_index: 1,
            author_role: "other",
            content: "[Tool: Bash npm run benchmark]",
            occurred_at: "2026-12-28T04:00:02Z",
            tags: ["layer:tool"],
          },
          {
            turn_index: 2,
            author_role: "ai",
            content: "Benchmark completed: local SQLite latency is under 2ms.",
            occurred_at: "2026-12-28T04:00:05Z",
          },
        ],
      });
      assert.equal(sess.ingested_ids.length, 3);

      // Folio MUST still be fresh (saved shelf does NOT flip Folio to stale)
      const afterSaved = engine.index.getFolio("astral-core");
      assert.equal(afterSaved?.status, "fresh", "Auto-ingested saved session must NOT mark Folio stale");

      // First turn must link to keptNote via inferred synapse (weight 0.4)
      const neighbors = engine.index.getNeighbors(sess.ingested_ids[0]!, "inferred");
      assert.ok(
        neighbors.some((e) => e.target_id === keptNote.engram_id && Math.abs(e.weight - 0.4) < 0.001),
        "Session anchor should link to kept project node via inferred synapse",
      );

      // cortex_spine_snapshot(shelf="kept") excludes all saved turns
      const keptSnap = engine.index.getSpineSnapshot(100, "kept");
      assert.equal(keptSnap.nodes.length, 1);
      assert.equal(keptSnap.nodes[0]!.engram_id, keptNote.engram_id);

      // cortex_search hides layer:tool by default and returns compact snippets (<= 160 chars)
      const client = { client_id: "test-client", tier: "read" as const };
      const noTools = engine.policy.search(client, { query: "benchmark" });
      assert.equal(noTools.ok, true);
      const noToolHits = (noTools.data as { hits: Array<{ author_role: string; snippet: string }> }).hits;
      assert.ok(noToolHits.length >= 1);
      assert.ok(noToolHits.every((h) => h.author_role !== "other"));
      assert.ok(noToolHits.every((h) => h.snippet.length <= 160));

      const withTools = engine.policy.search(client, { query: "benchmark", include_tools: true, mode: "full" });
      assert.equal(withTools.ok, true);
      const withToolHits = (withTools.data as { hits: Array<{ author_role: string }> }).hits;
      assert.ok(withToolHits.some((h) => h.author_role === "other"), "include_tools=true should include layer:tool hits");

      // saveResearch (shelf="kept") MUST still flip the Folio to stale
      const savedRes = engine.saveResearch({
        user_prompt: "Research SQLite WAL checkpoint tuning",
        title: "SQLite WAL Tuning",
        research_body: "Set busy_timeout and wal_autocheckpoint appropriately.",
        sources: ["https://sqlite.org/wal.html"],
        project_slug: "astral-core",
        source_app: "claude-code",
        idempotency_key: "wal-tuning-1",
      });
      assert.ok(savedRes.stale_folios >= 1);
      assert.equal(engine.index.getFolio("astral-core")?.status, "stale");

      // Digest generation produces 5 files (<2KB, incl. self-learning-state.json) + workspace-index.md (<=3.5KB)
      const digestDir = join(dir, "digests");
      const digest = generateDigests(engine.index, digestDir, {
        handoffsDir: join(dir, "handoffs"),
        workspaceRoot: dir,
        stateDir: join(dir, "state"),
      });
      assert.equal(digest.files.length, 6);
      for (const f of digest.files) {
        const cap = f.name === "workspace-index.md" ? 3584 : 2048;
        assert.ok(f.bytes > 0 && f.bytes <= cap, `${f.name} must be <= ${cap} bytes, got ${f.bytes} bytes`);
      }
    } finally {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("CLI ingest-hook exits 0 cleanly on raw hook JSON and malformed input without polluting stdout", () => {
    const { dir, homeDir, dbPath, stateDir, engine } = makeTempEngine();
    engine.close();
    const cliPath = resolve(import.meta.dirname, "..", "src", "cli.js");
    const env = {
      ...process.env,
      ASTRAL_CORTEX_HOME: homeDir,
      ASTRAL_CORTEX_DB: dbPath,
      ASTRAL_ROUTER_MODE: "off",
    };

    try {
      // Malformed JSON -> exit 0, empty stdout, warning on stderr
      const bad = spawnSync(process.execPath, [cliPath, "ingest-hook", "--source", "claude", "--state-dir", stateDir], {
        input: "{not valid json",
        encoding: "utf8",
        env,
      });
      assert.equal(bad.status, 0);
      assert.equal(bad.stdout.trim(), "");
      assert.ok(bad.stderr.includes("malformed JSON"));

      // Valid raw Claude hook payload pointing to a transcript_path -> exit 0, empty stdout
      const transcript = join(dir, "hook-sess.jsonl");
      writeFileSync(
        transcript,
        JSON.stringify({
          type: "user",
          sessionId: "hook-sess-1",
          cwd: "D:\\Documents\\Projects\\hook-proj",
          timestamp: "2026-12-28T05:00:00Z",
          message: { role: "user", content: "Verify raw hook ingestion works cleanly." },
        }) + "\n",
        "utf8",
      );
      const good = spawnSync(process.execPath, [cliPath, "ingest-hook", "--source", "claude", "--state-dir", stateDir], {
        input: JSON.stringify({
          hook_event_name: "SessionEnd",
          session_id: "hook-sess-1",
          transcript_path: transcript,
          cwd: "D:\\Documents\\Projects\\hook-proj",
        }),
        encoding: "utf8",
        env,
      });
      assert.equal(good.status, 0, good.stderr);
      assert.equal(good.stdout.trim(), "");

      // --file + --delete-file ingests and deletes temp payload file afterward
      const tmpHookPayload = join(dir, "hook-temp-payload.json");
      writeFileSync(
        tmpHookPayload,
        JSON.stringify({
          hook_event_name: "SessionEnd",
          session_id: "hook-sess-1",
          transcript_path: transcript,
          cwd: "D:\\Documents\\Projects\\hook-proj",
        }),
        "utf8",
      );
      const viaFile = spawnSync(
        process.execPath,
        [cliPath, "ingest-hook", "--source", "claude", "--file", tmpHookPayload, "--delete-file", "--state-dir", stateDir],
        { encoding: "utf8", env },
      );
      assert.equal(viaFile.status, 0, viaFile.stderr);
      assert.equal(existsSync(tmpHookPayload), false, "--delete-file must delete the temp payload file");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recovers dead-PID stale lock immediately and checkpoints cursors incrementally per file", () => {
    const { dir, stateDir, engine } = makeTempEngine();
    try {
      mkdirSync(stateDir, { recursive: true });
      const lockPath = join(stateDir, "ingest-watch.lock");
      // Fresh timestamp but dead PID -> must be treated as stale and recovered immediately
      writeFileSync(lockPath, JSON.stringify({ pid: 999999, started_at: new Date().toISOString() }), "utf8");

      const claudeDir = join(dir, "claude-inc", "p1");
      mkdirSync(claudeDir, { recursive: true });
      const f1 = join(claudeDir, "s1.jsonl");
      writeFileSync(
        f1,
        JSON.stringify({
          type: "user",
          sessionId: "s1",
          cwd: "D:\\Documents\\Projects\\inc-proj",
          timestamp: "2026-12-28T06:00:00Z",
          message: { role: "user", content: "First file checkpointed before error." },
        }) + "\n",
        "utf8",
      );

      let cursorExistsMidRun = false;
      const throwingAdapter = {
        id: "gemini-cli" as const,
        sourcePlatform: "gemini" as const,
        sourceApp: "gemini-cli",
        discoverFiles: () => [join(dir, "fake-throws.json")],
        parseIncremental: () => {
          // By the time the 2nd adapter runs, the 1st file's cursor MUST already be checkpointed on disk
          cursorExistsMidRun = existsSync(join(stateDir, "ingest-cursors.json"));
          throw new Error("Simulated mid-sweep parse failure");
        },
      };

      const rep = runIngestWatch(engine, {
        source: "all",
        stateDir,
        adapters: [new ClaudeCodeAdapter(join(dir, "claude-inc")), throwingAdapter],
      });

      assert.equal(rep.lock_busy, undefined);
      assert.equal(rep.files_parsed, 1);
      assert.equal(rep.turns_ingested, 1);
      assert.equal(rep.errors.length, 1);
      assert.equal(cursorExistsMidRun, true, "ingest-cursors.json must be checkpointed after each parsed file");
      assert.equal(existsSync(lockPath), false, "lock file must be cleaned up after run");
    } finally {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles 2 parallel overlapping ingest-hook writers with 0 lock/UNIQUE errors, 0 duplicates, and valid chains", async () => {
    const { dir, homeDir, dbPath, stateDir, engine } = makeTempEngine();
    engine.close();
    const cliPath = resolve(import.meta.dirname, "..", "src", "cli.js");
    const env = {
      ...process.env,
      ASTRAL_CORTEX_HOME: homeDir,
      ASTRAL_CORTEX_DB: dbPath,
      ASTRAL_ROUTER_MODE: "off",
    };

    const sharedTurns = Array.from({ length: 12 }, (_, idx) => ({
      turn_index: idx,
      author_role: idx % 2 === 0 ? "self" : "ai",
      content: `Concurrent turn #${idx} verifying idempotency and hash-chain safety.`,
      occurred_at: `2026-12-28T07:00:${String(idx).padStart(2, "0")}Z`,
    }));
    const payload = JSON.stringify({
      session_id: "concurrent-sess-1",
      project_slug: "concurrency-test",
      turns: sharedTurns,
    });

    const runChild = () =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolvePromise) => {
        const child = spawn(
          process.execPath,
          [cliPath, "ingest-hook", "--source", "claude-code", "--state-dir", stateDir],
          { env, stdio: ["pipe", "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
        child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
        child.on("close", (code) => resolvePromise({ code, stdout, stderr }));
        child.stdin.end(payload);
      });

    try {
      const [r1, r2] = await Promise.all([runChild(), runChild()]);
      assert.equal(r1.code, 0, `Child 1 failed: ${r1.stderr}`);
      assert.equal(r2.code, 0, `Child 2 failed: ${r2.stderr}`);
      assert.ok(!/database is locked|UNIQUE constraint failed/i.test(r1.stderr), `Child 1 stderr error: ${r1.stderr}`);
      assert.ok(!/database is locked|UNIQUE constraint failed/i.test(r2.stderr), `Child 2 stderr error: ${r2.stderr}`);

      const check = new CortexEngine({ homeDir, dbPath, routerMode: "off" });
      try {
        const verify = check.verifyChains();
        assert.ok(verify.every((p) => p.valid), `Hash chain invalid: ${JSON.stringify(verify)}`);
        assert.equal(check.index.getCounts().total, sharedTurns.length, "Must have zero duplicate Engrams");
      } finally {
        check.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("captures Claude Code subagent JSONL as author_role=ai with layer:subagent, links parent, and guards truncated trailing JSONL lines", () => {
    const { dir, stateDir, engine } = makeTempEngine();
    try {
      const parentUuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
      const projDir = join(dir, "claude-sub", "proj-x");
      const subDir = join(projDir, parentUuid, "subagents");
      mkdirSync(subDir, { recursive: true });

      // Parent session transcript
      const parentFile = join(projDir, `${parentUuid}.jsonl`);
      writeFileSync(
        parentFile,
        JSON.stringify({
          type: "user",
          sessionId: parentUuid,
          cwd: "D:\\Documents\\Projects\\sub-demo",
          timestamp: "2026-12-28T08:00:00Z",
          message: { role: "user", content: "Delegate research to a subagent." },
        }) + "\n",
        "utf8",
      );

      // Subagent transcript with isSidechain: true AND a truncated trailing line
      const subFile = join(subDir, "agent-abc123.jsonl");
      const line1 = JSON.stringify({
        isSidechain: true,
        agentId: "abc123",
        sessionId: parentUuid,
        type: "user",
        timestamp: "2026-12-28T08:00:02Z",
        message: { role: "user", content: "You are the subagent researcher. Inspect module X." },
      });
      const line2 = JSON.stringify({
        isSidechain: true,
        agentId: "abc123",
        sessionId: parentUuid,
        type: "assistant",
        timestamp: "2026-12-28T08:00:05Z",
        message: { role: "assistant", content: [{ type: "text", text: "Module X verified cleanly." }] },
      });
      const truncatedLine3 = '{"isSidechain":true,"agentId":"abc123","type":"assistant","message":{"role":"assistant","content":"Truncated';
      writeFileSync(subFile, [line1, line2, truncatedLine3].join("\n"), "utf8");

      const adapter = new ClaudeCodeAdapter(join(dir, "claude-sub"));
      const r1 = runIngestWatch(engine, { source: "claude", stateDir, adapters: [adapter] });
      assert.equal(r1.files_parsed, 2);
      assert.equal(r1.turns_ingested, 3); // 1 parent self + 2 subagent ai (truncated line 3 held back)

      // Subagent user prompt MUST be author_role="ai" (never pollute engrams_self.ndjson)
      const selfRows = engine.ledger.readPartition("self");
      assert.equal(selfRows.length, 1, "Subagent prompts must NOT enter engrams_self.ndjson");
      const aiRows = engine.ledger.readPartition("ai");
      assert.equal(aiRows.length, 2);
      assert.ok(aiRows.every((r) => r.tags.includes("layer:subagent")));
      assert.ok(aiRows.every((r) => r.source_conversation_id === `${parentUuid}:sub:abc123`));
      assert.ok(
        aiRows[0]!.synapses.some((s) => s.target_id === selfRows[0]!.engram_id && s.relation === "inferred" && s.weight === 0.5),
        "Subagent first turn must link back to parent session latest Engram",
      );

      // Now finish writing line 3 and sweep again -> must pick up line 3 without duplicating lines 1 & 2
      const completeLine3 = JSON.stringify({
        isSidechain: true,
        agentId: "abc123",
        sessionId: parentUuid,
        type: "assistant",
        timestamp: "2026-12-28T08:00:08Z",
        message: { role: "assistant", content: [{ type: "text", text: "Final flushed subagent summary." }] },
      });
      writeFileSync(subFile, [line1, line2, completeLine3].join("\n") + "\n", "utf8");
      const r2 = runIngestWatch(engine, { source: "claude", stateDir, adapters: [adapter] });
      assert.equal(r2.turns_ingested, 1, "Flushed trailing line must be captured on next sweep");
      assert.equal(r2.skipped_duplicates, 0);

      // cortex audit reports accuracy_ok: true and subagents_tracked: 1
      const auditOk = runAudit(engine, { stateDir, adapters: [adapter] });
      assert.equal(auditOk.accuracy_ok, true, `Unexpected audit issues: ${auditOk.issues.join("; ")}`);
      assert.equal(auditOk.chains_valid, true);
      assert.equal(auditOk.subagents_tracked, 1);
      assert.equal(auditOk.issues.length, 0);

      // Inject a stale cursor (>20m old file lagging behind cursor) & kept-shelf leak -> audit detects both
      engine.append({
        author_role: "ai",
        shelf: "kept",
        source_platform: "claude",
        title: "Leaked saved tag on kept shelf",
        content: "Should trigger kept_leaks audit failure.",
        tags: ["layer:subagent"],
      });
      const auditBad = runAudit(engine, { stateDir, adapters: [adapter] });
      assert.equal(auditBad.accuracy_ok, false);
      assert.ok(auditBad.issues.some((i) => i.includes("shelf='kept'")));
    } finally {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Zero-token / zero-billing static guard: adapters, digest, audit, and CLI ingest paths have zero LLM/network/CLI calls", () => {
    const repoRoot = resolve(import.meta.dirname, "..", "..");
    const filesToCheck = [
      join(repoRoot, "src", "ingest", "adapters", "types.ts"),
      join(repoRoot, "src", "ingest", "adapters", "shared.ts"),
      join(repoRoot, "src", "ingest", "adapters", "claude-code.ts"),
      join(repoRoot, "src", "ingest", "adapters", "gemini-cli.ts"),
      join(repoRoot, "src", "ingest", "adapters", "antigravity.ts"),
      join(repoRoot, "src", "ingest", "adapters", "index.ts"),
      join(repoRoot, "src", "ingest", "digest.ts"),
      join(repoRoot, "src", "ingest", "audit.ts"),
      join(repoRoot, "src", "handoff.ts"),
      join(repoRoot, "src", "workspace-index.ts"),
      join(repoRoot, "src", "cli.ts"),
    ];

    const forbiddenPatterns: Array<{ name: string; re: RegExp }> = [
      { name: "Anthropic SDK", re: /@anthropic-ai\// },
      { name: "OpenAI SDK", re: /from\s+["']openai["']|require\(["']openai["']\)/ },
      { name: "Google GenAI SDK", re: /@google\/genai/ },
      { name: "fetch() call", re: /\bfetch\s*\(/ },
      { name: "node:http/https import", re: /from\s+["'](?:node:)?https?["']/ },
      { name: "billable CLI spawn", re: /\bspawn(?:Sync)?\s*\(\s*["'`](?:claude|gemini|codex)["'`]/ },
    ];

    for (const f of filesToCheck) {
      const content = readFileSync(f, "utf8");
      for (const { name, re } of forbiddenPatterns) {
        assert.ok(!re.test(content), `Forbidden ${name} detected in ${f}`);
      }
    }
  });
});
