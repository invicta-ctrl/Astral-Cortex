import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { CortexEngine } from "../src/engine.js";
import { claimHandoff, packHandoffs, releaseHandoff, setHandoff, showHandoff } from "../src/handoff.js";
import { ClaudeCodeAdapter, GeminiCliAdapter, runIngestWatch } from "../src/ingest/adapters/index.js";
import { deriveProjectSlug } from "../src/ingest/adapters/shared.js";
import { runAudit } from "../src/ingest/audit.js";
import { writeWorkspaceIndex } from "../src/workspace-index.js";

describe("Multi-Account Session Capture, Zero-LLM Handoff CLI & Workspace Indexer", () => {
  it("names a project after its last folder for Windows and POSIX paths on any OS", () => {
    assert.equal(deriveProjectSlug("C:\\work\\demo-app\\", "missing.json"), "demo-app");
    assert.equal(deriveProjectSlug("/home/bob/demo-app", "missing.json"), "demo-app");
  });

  it("discovers multiple Claude and Gemini profile roots, stamps safe account:* tags, preserves subagent ordering, and reports by_account in audit", () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-multiacc-"));
    const homeDir = join(dir, "home");
    const dbPath = join(dir, "index", "cortex.sqlite");
    const stateDir = join(dir, "state");
    mkdirSync(stateDir, { recursive: true });
    const engine = new CortexEngine({ homeDir, dbPath, routerMode: "off" });

    try {
      // Two Claude profile dirs (slot 1 with parent + subagent, slot 2 via accounts.json with unsafe email slot sanitized)
      const c1 = join(dir, "claude-acct-one");
      const c2 = join(dir, "claude-acct-two");
      const parentUuid = "11111111-1111-1111-1111-111111111111";
      mkdirSync(join(c1, "projects", "p1", parentUuid, "subagents"), { recursive: true });
      mkdirSync(join(c2, "projects", "p2"), { recursive: true });
      writeFileSync(
        join(c1, "projects", "p1", `${parentUuid}.jsonl`),
        JSON.stringify({ type: "user", sessionId: parentUuid, cwd: "D:\\work\\proj-a", timestamp: "2026-12-28T10:00:00Z", message: { role: "user", content: "Parent prompt on slot 1." } }) + "\n",
      );
      writeFileSync(
        join(c1, "projects", "p1", parentUuid, "subagents", "agent-sub1.jsonl"),
        JSON.stringify({ isSidechain: true, agentId: "sub1", sessionId: parentUuid, type: "user", timestamp: "2026-12-28T10:00:02Z", message: { role: "user", content: "Subagent delegated task." } }) + "\n",
      );
      writeFileSync(
        join(c2, "projects", "p2", "sess-c2.jsonl"),
        JSON.stringify({ type: "user", sessionId: "sess-c2", cwd: "D:\\work\\proj-b", timestamp: "2026-12-28T10:05:00Z", message: { role: "user", content: "Second account prompt." } }) + "\n",
      );

      // Two Gemini CLI homes via env list GEMINI_CLI_HOMES (semicolon-separated)
      const g1 = join(dir, "gemini-one");
      const g2 = join(dir, "gemini-two");
      mkdirSync(join(g1, ".gemini", "tmp", "h1", "chats"), { recursive: true });
      mkdirSync(join(g2, ".gemini", "tmp", "h2", "chats"), { recursive: true });
      writeFileSync(
        join(g1, ".gemini", "tmp", "h1", "chats", "s1.json"),
        JSON.stringify({ sessionId: "gem-s1", messages: [{ type: "user", timestamp: "2026-12-28T11:00:00Z", content: "Gemini slot 1 note." }] }),
      );
      writeFileSync(
        join(g2, ".gemini", "tmp", "h2", "chats", "s2.json"),
        JSON.stringify({ sessionId: "gem-s2", messages: [{ type: "user", timestamp: "2026-12-28T11:01:00Z", content: "Gemini slot 2 note." }] }),
      );

      // accounts.json with canonical config_dir schema, profiles[] inactive entry skipped, missing projects/ skipped,
      // and unsafe email slot name sanitized to claude-2 (never leak email)
      const cInactive = join(dir, "claude-inactive");
      mkdirSync(join(cInactive, "projects", "p-off"), { recursive: true });
      writeFileSync(join(cInactive, "projects", "p-off", "ignored.jsonl"), JSON.stringify({ type: "user", message: { role: "user", content: "Should be skipped" } }) + "\n");
      const cNoProjects = join(dir, "claude-no-projects");
      mkdirSync(cNoProjects, { recursive: true });
      writeFileSync(join(cNoProjects, "stray.jsonl"), JSON.stringify({ type: "user", message: { role: "user", content: "Stray file outside projects/" } }) + "\n");
      writeFileSync(
        join(stateDir, "accounts.json"),
        JSON.stringify({
          profiles: [
            { provider: "claude", slot: "claude-1", config_dir: c1, active: true },
            { provider: "claude", slot: "leak@example.com", config_dir: c2 },
            { provider: "claude", slot: "claude-off", config_dir: cInactive, active: false },
            { provider: "claude", slot: "claude-empty", config_dir: cNoProjects, enabled: true },
          ],
        }),
      );

      const prevGemEnv = process.env.GEMINI_CLI_HOMES;
      const prevClaudeEnv = process.env.CLAUDE_CONFIG_DIRS;
      delete process.env.CLAUDE_CONFIG_DIRS;
      process.env.GEMINI_CLI_HOMES = `${g1};${g2}`;

      try {
        const claudeAdapter = new ClaudeCodeAdapter(undefined, stateDir);
        const claudeFiles = claudeAdapter.discoverFiles();
        assert.equal(claudeFiles.length, 3);
        assert.ok(claudeFiles.indexOf(claudeFiles.find((f) => f.includes(`${parentUuid}.jsonl`))!) < claudeFiles.indexOf(claudeFiles.find((f) => f.includes("agent-sub1.jsonl"))!), "Parent must precede subagent");

        const geminiAdapter = new GeminiCliAdapter(undefined, stateDir);
        assert.equal(geminiAdapter.discoverFiles().length, 2);

        const rep = runIngestWatch(engine, { source: "all", stateDir, adapters: [claudeAdapter, geminiAdapter] });
        assert.equal(rep.turns_ingested, 5);

        const allEngrams = engine.ledger.readAll();
        const allTags = allEngrams.flatMap((e) => e.tags);
        assert.ok(allTags.includes("account:claude-1"));
        assert.ok(allTags.includes("account:claude-2"));
        assert.ok(allTags.includes("account:gemini-1"));
        assert.ok(allTags.includes("account:gemini-2"));
        assert.ok(!allTags.some((t) => t.includes("@") || t.includes("\\") || t.includes("claude-acct-one")));

        // Subagent prompt strictly in ai partition
        const subRec = allEngrams.find((e) => e.tags.includes("layer:subagent"));
        assert.equal(subRec?.author_role, "ai");

        // Multi-root audit reports by_account
        const audit = runAudit(engine, { stateDir, adapters: [claudeAdapter, geminiAdapter] });
        assert.equal(audit.accuracy_ok, true, audit.issues.join("; "));
        assert.equal(audit.by_account["claude-1"], 2);
        assert.equal(audit.by_account["claude-2"], 1);
        assert.equal(audit.by_account["gemini-1"], 1);
        assert.equal(audit.by_account["gemini-2"], 1);
      } finally {
        if (prevGemEnv === undefined) delete process.env.GEMINI_CLI_HOMES;
        else process.env.GEMINI_CLI_HOMES = prevGemEnv;
        if (prevClaudeEnv === undefined) delete process.env.CLAUDE_CONFIG_DIRS;
        else process.env.CLAUDE_CONFIG_DIRS = prevClaudeEnv;
      }
    } finally {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces handoff locks, strips paths/emails/secrets, caps show/pack sizes, and runs CLI cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-handoff-"));
    const homeDir = join(dir, "home");
    const dbPath = join(dir, "index", "cortex.sqlite");
    const handoffsDir = join(dir, "handoffs");
    const packPath = join(dir, "digests", "handoff-pack.md");
    const engine = new CortexEngine({ homeDir, dbPath, routerMode: "off" });

    try {
      // Seed saved turns (including layer:tool noise which MUST be excluded from handoff show)
      engine.ingestSession({
        session_id: "sess-ho-1",
        source_app: "claude-code",
        project_slug: "astral-cortex",
        turns: [
          { turn_index: 0, author_role: "self", content: "Check lock semantics.", occurred_at: "2026-12-28T12:00:00Z" },
          { turn_index: 1, author_role: "other", content: "[Tool: Bash git status]", occurred_at: "2026-12-28T12:00:01Z", tags: ["layer:tool"] },
          { turn_index: 2, author_role: "ai", content: "Lock semantics verified cleanly.", occurred_at: "2026-12-28T12:00:02Z" },
        ],
      });

      const claimed = claimHandoff({ project: "astral-cortex", owner: "claude-1", ttlHours: 4, dir: handoffsDir, nowMs: Date.parse("2026-12-28T12:00:00Z") });
      assert.equal(claimed.owner_slot, "claude-1");
      assert.equal(claimed.lock_expires_at, "2026-12-28T16:00:00.000Z");

      // Collision refused for another active slot without --force
      assert.throws(() => claimHandoff({ project: "astral-cortex", owner: "claude-2", dir: handoffsDir, nowMs: Date.parse("2026-12-28T13:00:00Z") }), /Lock collision/);
      assert.throws(() => setHandoff({ project: "astral-cortex", owner: "claude-2", branch: "main", head: "abc", next: "fail", dir: handoffsDir, nowMs: Date.parse("2026-12-28T13:00:00Z") }), /Lock collision/);

      // Same owner sets checkpoint with sensitive values + worktree path + >5 decisions/blockers
      const secretKey = "sk-proj-HandoffSecretKey1234567890ABCD";
      const updated = setHandoff({
        project: "astral-cortex",
        owner: "claude-1",
        branch: "main",
        head: "019ba01",
        next: `Review D:\\Users\\owner\\secret\\file.ts and /Users/alice/.ssh/id_rsa email owner@example.com key ${secretKey}`,
        sync: "clean",
        verified: "npm test green",
        decisions: ["d1", "d2", "d3", "d4", "d5", "d6-trimmed"],
        blockers: ["b1", "b2", "b3", "b4", "b5", "b6-trimmed"],
        worktrees: ["C:\\work\\wt-alpha", "/home/bob/wt-beta"],
        dir: handoffsDir,
        nowMs: Date.parse("2026-12-28T13:30:00Z"),
      });
      assert.equal(updated.accepted_decisions.length, 5);
      assert.equal(updated.open_blockers.length, 5);
      assert.deepEqual(updated.worktrees, ["wt-alpha", "wt-beta"]);

      // Show (<= 1.5 KB, excludes layer:tool) in BOTH md and json formats
      const shown = showHandoff({ project: "astral-cortex", format: "md", dir: handoffsDir, index: engine.index });
      assert.ok(shown.bytes <= 1536, `handoff show exceeded 1.5KB: ${shown.bytes}`);
      assert.ok(shown.snippets.every((s) => s.author_role !== "other"));
      assert.ok(!shown.text.includes("owner@example.com"));
      assert.ok(!shown.text.includes("D:\\Users\\"));
      assert.ok(!shown.text.includes("/Users/alice"));
      assert.ok(!shown.text.includes(secretKey));

      const shownJson = showHandoff({ project: "astral-cortex", format: "json", dir: handoffsDir, index: engine.index });
      assert.ok(shownJson.bytes <= 1536, `handoff show json exceeded 1.5KB: ${shownJson.bytes}`);
      assert.ok(!shownJson.text.includes("owner@example.com"));
      assert.ok(!shownJson.text.includes("D:\\Users\\"));
      assert.ok(!shownJson.text.includes("/Users/alice"));
      assert.ok(!shownJson.text.includes(secretKey));
      JSON.parse(shownJson.text); // must remain valid JSON

      // Pack (<= 2 KB, scrubbed for Gemini Web / Duet)
      const packed = packHandoffs({ project: "astral-cortex", outPath: packPath, dir: handoffsDir });
      assert.ok(packed.bytes <= 2048, `handoff pack exceeded 2KB: ${packed.bytes}`);
      const packText = readFileSync(packPath, "utf8");
      assert.ok(!packText.includes(secretKey));
      assert.ok(!packText.includes("owner@example.com"));
      assert.ok(!packText.includes("D:\\Users\\"));
      assert.ok(!packText.includes("/Users/alice"));

      // --force overrides active lock; release unlocks cleanly
      const forced = claimHandoff({ project: "astral-cortex", owner: "agy", force: true, dir: handoffsDir, nowMs: Date.parse("2026-12-28T13:45:00Z") });
      assert.equal(forced.owner_slot, "agy");
      const released = releaseHandoff({ project: "astral-cortex", owner: "agy", dir: handoffsDir, nowMs: Date.parse("2026-12-28T14:00:00Z") });
      assert.equal(released.owner_slot, "unlocked");
      assert.equal(released.lock_expires_at, null);

      // CLI collision exit non-zero check
      const cliPath = resolve(import.meta.dirname, "..", "src", "cli.js");
      const env = { ...process.env, ASTRAL_CORTEX_HOME: homeDir, ASTRAL_CORTEX_DB: dbPath, ASTRAL_ROUTER_MODE: "off" };
      const c1 = spawnSync(process.execPath, [cliPath, "handoff", "claim", "--project", "cli-proj", "--owner", "claude-1", "--dir", handoffsDir], { encoding: "utf8", env });
      assert.equal(c1.status, 0, c1.stderr);
      const c2 = spawnSync(process.execPath, [cliPath, "handoff", "set", "--project", "cli-proj", "--owner", "duet-1", "--branch", "main", "--head", "abc", "--next", "noop", "--dir", handoffsDir], { encoding: "utf8", env });
      assert.notEqual(c2.status, 0, "Expected non-zero exit code on lock collision");
    } finally {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("generates compact workspace-index.md (<=3.5KB) and WORKSPACE_INDEX.json (<=4KB) skipping noise dirs and personal notes", () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-wsidx-"));
    const wsRoot = join(dir, "workspace");
    const vaultDir = join(dir, "vault");
    const outDir = join(dir, "digests");

    try {
      mkdirSync(join(wsRoot, "cortex", "src"), { recursive: true });
      mkdirSync(join(wsRoot, "cortex", "tests"), { recursive: true });
      mkdirSync(join(wsRoot, "cortex", "node_modules", "ignored-pkg"), { recursive: true });
      mkdirSync(join(wsRoot, "cortex", ".git"), { recursive: true });
      mkdirSync(join(wsRoot, "cortex", "dist"), { recursive: true });
      mkdirSync(join(wsRoot, "00-Inbox"), { recursive: true });
      writeFileSync(join(wsRoot, "00-Inbox", "diary.md"), "PERSONAL_SECRET_NOTE_CONTENT_DO_NOT_READ");
      writeFileSync(join(wsRoot, "cortex", "package.json"), JSON.stringify({ name: "astral-cortex", description: "Local-first memory engine" }));
      writeFileSync(join(wsRoot, "cortex", "src", "cli.ts"), "");
      writeFileSync(join(wsRoot, "cortex", "README.md"), "# Cortex");
      mkdirSync(join(wsRoot, "router", "src"), { recursive: true });
      writeFileSync(join(wsRoot, "router", "Cargo.toml"), '[package]\nname = "astral-router"\ndescription = "Local routing engine"\n');
      writeFileSync(join(wsRoot, "router", "src", "main.rs"), "");

      const res = writeWorkspaceIndex({ rootDir: wsRoot, outDir, vaultDir });
      assert.ok(existsSync(res.md_path));
      assert.ok(res.json_path && existsSync(res.json_path));
      assert.ok(res.md_bytes <= 3584, `workspace-index.md exceeded 3.5KB: ${res.md_bytes}`);
      assert.ok(res.json_bytes <= 4096, `WORKSPACE_INDEX.json exceeded 4KB: ${res.json_bytes}`);

      const md = readFileSync(res.md_path, "utf8");
      const json = readFileSync(res.json_path!, "utf8");
      assert.ok(md.includes("cortex") && md.includes("router"));
      assert.ok(!md.includes("00-Inbox") && !md.includes("PERSONAL_SECRET_NOTE_CONTENT"));
      assert.ok(!json.includes("node_modules") && !json.includes("PERSONAL_SECRET_NOTE_CONTENT"));
      assert.ok(!json.includes(wsRoot), "Must not leak absolute workspace root paths");
      const parsed = JSON.parse(json) as { repos: Array<{ name: string }> };
      assert.equal(parsed.repos.length, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
