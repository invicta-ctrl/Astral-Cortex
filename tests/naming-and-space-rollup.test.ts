import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CANONICAL_SPACES,
  isJunkProjectSlug,
  normalizeCwdToProject,
  resolveSpaceAndSubproject,
} from "../src/brain-meta/index.js";
import { CortexEngine } from "../src/engine.js";
import { deriveProjectSlug } from "../src/ingest/adapters/shared.js";
import {
  backfillTitlesAndSpaces,
  deriveDisplayTitleForEngram,
  deriveSessionTitle,
  extractTurnTitleCandidate,
  formatCleanAppName,
} from "../src/ingest/titles.js";
import { handleIpcRequest } from "../src/ipc/server.js";
import { PARTITION_FILES } from "../src/ledger/store.js";

function makeTempEnv(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const homeDir = join(root, "home");
  const vaultDir = join(root, "vault");
  const dbPath = join(root, "runtime", "cortex.sqlite");
  mkdirSync(vaultDir, { recursive: true });
  return { root, homeDir, vaultDir, dbPath };
}

test("Spaces 1: CWD worktree & subfolder normalization + junk basename rejection", () => {
  // Walk up past worktree and subfolder segments
  assert.equal(normalizeCwdToProject("D:\\work\\Astral\\cortex\\worktrees\\brain-ipc"), "cortex");
  assert.equal(normalizeCwdToProject("D:\\work\\Astral\\cortex\\.worktrees\\feat-x"), "cortex");
  assert.equal(normalizeCwdToProject("D:\\work\\Astral\\memoria\\src\\components\\"), "memoria");
  assert.equal(normalizeCwdToProject("/opt/repos/my-service/dist"), "my-service");
  assert.equal(normalizeCwdToProject("D:\\work\\ai-drama-studio\\03-production\\shots"), "ai-drama-studio");
  assert.equal(normalizeCwdToProject("/opt/repos/monorepo/packages/core/src"), "monorepo");
  assert.equal(normalizeCwdToProject("/opt/repos/desktop-client/src-tauri"), "desktop-client");

  // Reject junk/temp/random worktree/home basenames
  assert.equal(isJunkProjectSlug("a100-test-1"), true);
  assert.equal(isJunkProjectSlug("charming-mendeleev-abc123"), true);
  assert.equal(isJunkProjectSlug("scratch-tmp"), true);
  assert.equal(isJunkProjectSlug("figure-tools"), true);
  assert.equal(isJunkProjectSlug("desktop-ready"), true);
  assert.equal(isJunkProjectSlug("my-app"), true);
  assert.equal(normalizeCwdToProject("D:\\work\\a100-test-1"), null);
  assert.equal(normalizeCwdToProject("/tmp/charming-mendeleev-abc"), null);
  assert.equal(normalizeCwdToProject("/tmp/scratch-tmp"), null);
  assert.equal(normalizeCwdToProject("/tmp/scratch-1234/notes"), null);
  assert.equal(normalizeCwdToProject("C:\\Users\\alice"), null);
  assert.equal(normalizeCwdToProject("/home/alice"), null);
  assert.equal(deriveProjectSlug("C:\\Users\\alice", "missing.json"), null);
  assert.equal(deriveProjectSlug("D:\\work\\Astral\\cortex\\worktrees\\brain-ipc", "missing.json"), "cortex");

  // Real on-disk git worktree `.git` pointer resolves to main checkout root
  const tmp = mkdtempSync(join(tmpdir(), "cortex-gitwt-"));
  try {
    const mainRepo = join(tmp, "astral-demo");
    const wtDir = join(tmp, "wt-temp", "random-worker");
    mkdirSync(join(mainRepo, ".git", "worktrees", "random-worker"), { recursive: true });
    mkdirSync(join(wtDir, "src"), { recursive: true });
    writeFileSync(
      join(wtDir, ".git"),
      `gitdir: ${join(mainRepo, ".git", "worktrees", "random-worker")}\n`,
      "utf8",
    );
    assert.equal(normalizeCwdToProject(join(wtDir, "src")), "astral-demo");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Spaces 2: All 10 Canonical Spaces & Title-Case subproject rollup", () => {
  assert.equal(CANONICAL_SPACES.length, 10);

  assert.deepEqual(resolveSpaceAndSubproject({ project_slug: "cortex" }), {
    space_name: "Astral Ecosystem",
    subproject: "Astral Cortex",
  });
  assert.deepEqual(resolveSpaceAndSubproject({ project_slug: "memoria" }), {
    space_name: "Astral Ecosystem",
    subproject: "Memoria",
  });
  assert.deepEqual(resolveSpaceAndSubproject({ project_slug: "astral-bridge-core" }), {
    space_name: "Astral Ecosystem",
    subproject: "Astral Bridge",
  });
  assert.deepEqual(resolveSpaceAndSubproject({ cwd: "D:\\work\\a100-test-1" }), {
    space_name: "Astral Ecosystem",
    subproject: "Astral Core",
  });
  assert.deepEqual(resolveSpaceAndSubproject({ project_slug: "salo-app" }), {
    space_name: "Kawing & Co.",
    subproject: "Salo by Kawing",
  });
  assert.deepEqual(resolveSpaceAndSubproject({ project_slug: "kawing-site" }), {
    space_name: "Kawing & Co.",
    subproject: "Kawing & Co.",
  });
  assert.deepEqual(resolveSpaceAndSubproject({ project_slug: "lh-dashboard" }), {
    space_name: "Logistics Hub",
    subproject: "Logistics Hub",
  });
  assert.deepEqual(resolveSpaceAndSubproject({ cwd: "D:\\work\\03-production\\shots" }), {
    space_name: "AI Drama Studio",
    subproject: "AI Drama Studio",
  });
  assert.equal(
    resolveSpaceAndSubproject({ title: "STEELDES Beam Footing Design", content: "CELE structural engineering review" }).space_name,
    "Civil Engineering",
  );
  assert.equal(
    resolveSpaceAndSubproject({ title: "Daily log", content: "Morning workout and personal journal reflection" }).space_name,
    "Personal Life",
  );
  assert.equal(
    resolveSpaceAndSubproject({ title: "HAU-USC", content: "Angelite student council resolution draft" }).space_name,
    "Leadership & Organizations",
  );
  assert.equal(
    resolveSpaceAndSubproject({ title: "Retrieval study", content: "Benchmark study and literature review notes", shelf: "kept", tags: ["research"] }).space_name,
    "Research & Innovation",
  );
  assert.equal(
    resolveSpaceAndSubproject({ title: "Q4 Budget", content: "Monthly invoice reconciliation and tax filing" }).space_name,
    "Finance",
  );
  assert.deepEqual(resolveSpaceAndSubproject({ project_slug: "scratch-tmp", content: "misc" }), {
    space_name: "Unsorted",
    subproject: null,
  });
  assert.deepEqual(resolveSpaceAndSubproject({ project_slug: "charming-mendeleev-xyz", content: "hello" }), {
    space_name: "Unsorted",
    subproject: null,
  });
});

test("Titles 1: Extraction, trivial turn skipping, XML/path/UUID stripping, 60-char clamp & fallback", () => {
  assert.equal(formatCleanAppName("claude-code"), "Claude Code");
  assert.equal(formatCleanAppName("gemini-cli"), "Gemini CLI");
  assert.equal(formatCleanAppName("chatgpt"), "ChatGPT");
  assert.equal(formatCleanAppName("deepseek"), "DeepSeek");
  assert.equal(formatCleanAppName("antigravity"), "Antigravity");

  // Skip trivial turns
  for (const trivial of ["hi", "hello", "hey", "continue", "yes", "no", "ok", "okay", "push", "commit", "thanks", "proceed", "go ahead", "do it", "sounds good"]) {
    assert.equal(extractTurnTitleCandidate(trivial), null, `Expected trivial turn skipped: "${trivial}"`);
  }

  // Strip XML wrappers, @"..." paths, # Mission: prefix, UUIDs & long hex hashes; prefer Markdown heading
  const messy = [
    "<system-reminder>Ignore this hook payload</system-reminder>",
    "<USER_REQUEST>",
    "# Mission: Build Deterministic Provenance Engine 12345678-1234-1234-1234-123456789abc",
    "Look at @\"C:\\work\\project\\README.md\" and deadbeef0123456789abcdef",
    "<pasted_content>Giant pasted block that should be ignored completely</pasted_content>",
    "</USER_REQUEST>",
  ].join("\n");
  const extracted = extractTurnTitleCandidate(messy);
  assert.equal(extracted, "Build Deterministic Provenance Engine");

  // Clamp cleanly at word boundary <= 60 chars
  const longTitle = extractTurnTitleCandidate("Implement a completely deterministic chronological provenance verification pipeline across all local partitions");
  assert.ok(longTitle && longTitle.length <= 60 && longTitle.endsWith("…"), `Unexpected clamp: "${longTitle}"`);

  // ALL-CAPS heading normalized cleanly
  assert.equal(extractTurnTitleCandidate("# SQLITE WAL CHECKPOINT TUNING"), "SQLite WAL Checkpoint Tuning");

  // ATK-2C: unclosed XML hidden blocks & [SYSTEM NOTIFICATION...] lines must never become titles
  assert.equal(extractTurnTitleCandidate("<pasted_content>SECRET HIDDEN PAYLOAD WITHOUT CLOSING TAG"), null);
  assert.equal(extractTurnTitleCandidate("<system-reminder>unclosed injected hook text"), null);
  assert.equal(extractTurnTitleCandidate("[SYSTEM NOTIFICATION from daemon] task finished"), null);
  assert.equal(
    extractTurnTitleCandidate("Clean summary line\n<pasted_content>unclosed leaked block"),
    "Clean summary line",
  );

  // Session title skips trivial turns & system events
  const sTitle = deriveSessionTitle(
    [
      { author_role: "self", content: "hi" },
      { author_role: "self", content: "<task-notification>done</task-notification>", tags: ["layer:system-event"] },
      { author_role: "ai", content: "How can I help today?" },
      { author_role: "self", content: "continue" },
      { author_role: "self", content: "Design the zero-copy pagination IPC endpoint for Memoria." },
    ],
    "claude-code",
    "2026-12-30T10:00:00Z",
  );
  assert.equal(sTitle, "Design the zero-copy pagination IPC endpoint for Memoria");

  // Fallback <Clean App Name> · <Mon DD> when only trivial turns exist
  assert.equal(
    deriveSessionTitle([{ author_role: "self", content: "ok" }], "claude-code", "2026-12-30T10:00:00Z"),
    "Claude Code · Dec 30",
  );

  // deriveDisplayTitleForEngram replaces raw session UUID title
  const rawReplaced = deriveDisplayTitleForEngram(
    {
      title: "claude-code session 12345678-1234-1234-1234-123456789abc #3",
      content: "Verify snapshot recovery after forced crash.",
      source_app: "claude-code",
      source_conversation_id: "12345678-1234-1234-1234-123456789abc",
      created_at: "2026-12-30T10:00:00Z",
    },
    new Map([["12345678-1234-1234-1234-123456789abc", "Clean Session Heading"]]),
  );
  assert.equal(rawReplaced, "Clean Session Heading");
});

test("Titles 2 & IPC: ingestSession clean title + turn:<n>, backfill-titles dry-run/apply hash-safe, IPC & MCP metadata + privacy", () => {
  const env = makeTempEnv("cortex-titles-");
  const engine = new CortexEngine({ homeDir: env.homeDir, dbPath: env.dbPath, vaultDir: env.vaultDir, routerMode: "off" });

  try {
    // 1. ingestSession produces clean title without UUID stuffing and stamps turn:<n>
    const sessUuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const ing = engine.ingestSession({
      session_id: sessUuid,
      source_app: "claude-code",
      project_slug: "cortex",
      turns: [
        { turn_index: 0, author_role: "self", content: "hi", occurred_at: "2026-12-30T10:00:00Z" },
        { turn_index: 1, author_role: "self", content: "Add space rollup and clean session titles with Elena Vance.", occurred_at: "2026-12-30T10:01:00Z" },
        { turn_index: 2, author_role: "ai", content: "Implemented canonical spaces and clean titles.", occurred_at: "2026-12-30T10:02:00Z" },
      ],
    });
    assert.equal(ing.ingested_ids.length, 3);
    const t1 = engine.ledger.getById(ing.ingested_ids[1])!;
    assert.ok(!t1.title.includes(sessUuid), "title must not contain raw UUID");
    assert.ok(!t1.title.includes("#1"), "title must not contain raw turn suffix");
    assert.ok(t1.title.includes("space rollup"), `unexpected title: ${t1.title}`);
    assert.ok(t1.tags.includes("turn:1"));

    // 2. Legacy raw-title record + private record for backfill & isolation checks
    const legacy = engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "claude",
      source_app: "claude-code",
      source_conversation_id: "bbbbbbbb-1111-2222-3333-444444444444",
      project_slug: "memoria",
      title: "claude-code session bbbbbbbb-1111-2222-3333-444444444444 #0",
      content: "# Neural Spine Layout\nOrganize nodes by region and Marcus Chen feedback.",
      created_at: "2026-12-29T10:00:00Z",
    });
    const priv = engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      project_slug: "cortex",
      title: "Secret Private Note",
      content: "Never expose this via IPC or MCP.",
      private: true,
    });

    // Clear columns directly to verify backfill-titles --dry-run (0 writes) vs --apply
    engine.index.batchUpdateDisplayMeta([
      { engram_id: legacy.engram_id, display_title: "", space_name: "", subproject: null },
    ]);

    const selfBytesBefore = readFileSync(join(engine.config.ledgerDir, PARTITION_FILES.self));
    const aiBytesBefore = readFileSync(join(engine.config.ledgerDir, PARTITION_FILES.ai));

    const dry = backfillTitlesAndSpaces(engine, { apply: false });
    assert.equal(dry.mode, "dry-run");
    assert.ok(dry.would_update_title >= 1);
    assert.ok(dry.would_update_space >= 1);
    assert.equal(engine.index.getPublicEngram(legacy.engram_id)?.display_title, "");

    const applied = backfillTitlesAndSpaces(engine, { apply: true });
    assert.equal(applied.mode, "apply");
    assert.equal(engine.index.getPublicEngram(legacy.engram_id)?.display_title, "Neural Spine Layout");
    assert.equal(engine.index.getPublicEngram(legacy.engram_id)?.space_name, "Astral Ecosystem");
    assert.equal(engine.index.getPublicEngram(legacy.engram_id)?.subproject, "Memoria");
    assert.ok(applied.by_space["Astral Ecosystem"] >= 4);

    // Zero NDJSON mutations & 100% valid hash chains
    assert.deepEqual(readFileSync(join(engine.config.ledgerDir, PARTITION_FILES.self)), selfBytesBefore);
    assert.deepEqual(readFileSync(join(engine.config.ledgerDir, PARTITION_FILES.ai)), aiBytesBefore);
    assert.equal(engine.verifyChains().every((r) => r.valid), true);

    // Preserved across rebuild()
    engine.index.rebuild(engine.ledger.readAll());
    assert.equal(engine.index.getPublicEngram(legacy.engram_id)?.display_title, "Neural Spine Layout");
    assert.equal(engine.index.getPublicEngram(legacy.engram_id)?.space_name, "Astral Ecosystem");

    // 3. Expose display_title, space_name, subproject on cortex_search (compact & full) + spine_snapshot
    const ctx = { client_id: "reader", tier: "suggest" as const };
    const compact = engine.policy.search(ctx, { query: "Neural Spine", mode: "compact" }).data as {
      hits: Array<{ engram_id: string; display_title: string; space_name: string; subproject: string | null }>;
    };
    const lHit = compact.hits.find((h) => h.engram_id === legacy.engram_id)!;
    assert.equal(lHit.display_title, "Neural Spine Layout");
    assert.equal(lHit.space_name, "Astral Ecosystem");
    assert.equal(lHit.subproject, "Memoria");

    const snap = engine.index.getSpineSnapshot(50, "kept");
    const lNode = snap.nodes.find((n) => n.engram_id === legacy.engram_id)!;
    assert.equal(lNode.display_title, "Neural Spine Layout");
    assert.equal(lNode.space_name, "Astral Ecosystem");
    assert.equal(lNode.subproject, "Memoria");

    // 4. Additive IPC methods: ipc_graph_nodes_page, ipc_read_engram, ipc_search + privacy isolation + redact_names_on_read
    engine.index.setRedactNamesOnRead(true);

    const pageResp = handleIpcRequest(engine, {
      jsonrpc: "2.0",
      id: 1,
      method: "ipc_graph_nodes_page",
      params: { shelf: "all", space_name: "Astral Ecosystem", limit: 2, offset: 0 },
    });
    const page = pageResp.result as { total: number; has_more: boolean; nodes: Array<{ engram_id: string; display_title: string; space_name: string; subproject: string | null }> };
    assert.ok(page.total >= 4);
    assert.equal(page.nodes.length, 2);
    assert.equal(page.has_more, true);
    assert.ok(page.nodes.every((n) => n.space_name === "Astral Ecosystem"));
    assert.ok(!page.nodes.some((n) => n.engram_id === priv.engram_id));
    assert.ok(!JSON.stringify(page).includes("Elena Vance"));

    const readOk = handleIpcRequest(engine, {
      jsonrpc: "2.0",
      id: 2,
      method: "ipc_read_engram",
      params: { engram_id: legacy.engram_id },
    });
    const readRow = readOk.result as { display_title: string; space_name: string; subproject: string | null; content: string };
    assert.equal(readRow.display_title, "Neural Spine Layout");
    assert.equal(readRow.space_name, "Astral Ecosystem");
    assert.equal(readRow.subproject, "Memoria");
    assert.ok(!readRow.content.includes("Marcus Chen"));

    const readPriv = handleIpcRequest(engine, {
      jsonrpc: "2.0",
      id: 3,
      method: "ipc_read_engram",
      params: { engram_id: priv.engram_id },
    });
    assert.equal(readPriv.error?.code, -32004, "private engram must be blocked on ipc_read_engram");

    const ipcSearch = handleIpcRequest(engine, {
      jsonrpc: "2.0",
      id: 4,
      method: "ipc_search",
      params: { query: "space rollup", shelf: "all" },
    });
    const sData = ipcSearch.result as { count: number; hits: Array<{ display_title: string; space_name: string; subproject: string | null }> };
    assert.ok(sData.count >= 1);
    assert.equal(sData.hits[0].space_name, "Astral Ecosystem");
    assert.ok(!JSON.stringify(sData).includes("Elena Vance"));

    // P1-1 / ATK-2E: private/redacted rows NEVER appear in backfill-titles samples or leak into sibling display_title
    const sharedPrivSid = "cccccccc-dddd-eeee-ffff-000000000001";
    const privTurn0 = engine.append({
      author_role: "self",
      shelf: "saved",
      source_platform: "claude",
      source_app: "claude-code",
      source_conversation_id: sharedPrivSid,
      title: "SUPER SECRET PRIVATE HEADING",
      content: "SUPER SECRET PRIVATE HEADING",
      created_at: "2026-12-28T10:00:00Z",
      private: true,
    });
    const pubTurn1 = engine.append({
      author_role: "ai",
      shelf: "saved",
      source_platform: "claude",
      source_app: "claude-code",
      source_conversation_id: sharedPrivSid,
      title: `claude-code session ${sharedPrivSid} #1`,
      content: "Public assistant reply in same session.",
      created_at: "2026-12-28T10:01:00Z",
    });
    const bfLeak = backfillTitlesAndSpaces(engine, { apply: true });
    assert.ok(!bfLeak.samples.some((s) => s.engram_id === privTurn0.engram_id));
    assert.ok(!JSON.stringify(bfLeak).includes("SUPER SECRET PRIVATE HEADING"));
    assert.ok(!String(engine.index.getPublicEngram(pubTurn1.engram_id)?.display_title ?? "").includes("SUPER SECRET"));

    // P1-2: getGraphNodesPage(scope="personal") enforces shelf='kept' AND pasted-origin tag fallback
    const savedSelf = engine.append({
      author_role: "self",
      shelf: "saved",
      source_platform: "claude",
      title: "Saved Turn",
      content: "Should not appear in personal page.",
    });
    const pastedTagOnly = engine.append({
      author_role: "self",
      shelf: "kept",
      source_platform: "manual",
      title: "Pasted Tag Only",
      content: "Tagged pasted AI without provenance row.",
      tags: ["origin:ai-drafted-pasted"],
    });
    engine.index.clearProvenanceTables();
    const personalPage = engine.index.getGraphNodesPage({ shelf: "all", scope: "personal", limit: 100 });
    const pIds = new Set(personalPage.nodes.map((n) => String(n.engram_id)));
    assert.ok(!pIds.has(savedSelf.engram_id), "personal page must enforce shelf='kept'");
    assert.ok(!pIds.has(pastedTagOnly.engram_id), "personal page must exclude pasted-origin tags even without provenance row");

    // ATK-4C: NaN / Infinity limit & offset never crash SQLite
    const nanPage = handleIpcRequest(engine, {
      jsonrpc: "2.0",
      id: 5,
      method: "ipc_graph_nodes_page",
      params: { shelf: "all", limit: Number.NaN, offset: Number.POSITIVE_INFINITY },
    });
    assert.equal(nanPage.error, undefined);
    const nanSearch = handleIpcRequest(engine, {
      jsonrpc: "2.0",
      id: 6,
      method: "ipc_search",
      params: { query: "Neural", limit: Number.NaN },
    });
    assert.equal(nanSearch.error, undefined);
    assert.ok(Array.isArray(engine.index.search({ query: "Neural", limit: Number.POSITIVE_INFINITY })));
  } finally {
    engine.close();
    rmSync(env.root, { recursive: true, force: true });
  }
});
