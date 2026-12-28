import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import AdmZip from "adm-zip";
import { exportArchive, restoreArchive } from "../src/archive.js";
import { defaultDbPath, defaultHomeDir, resolveCortexConfig, settingsPath, writeSavedHome } from "../src/config.js";
import { CortexEngine } from "../src/engine.js";
import { MOVED_MARKER, catchUp, listFiles, moveHome, rebuildCurrentIndex, useHome } from "../src/home.js";
import { PARTITION_FILES } from "../src/ledger/store.js";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");
const VARS = ["LOCALAPPDATA", "ASTRAL_CORTEX_HOME", "ASTRAL_CORTEX_DB", "ASTRAL_CORTEX_VAULT", "ASTRAL_CORTEX_KEY_REF", "ASTRAL_ROUTER_MODE"];

const AT = "2026-01-01T00:00:00.000Z";

/** Every test gets its own pretend PC, so nothing here can reach real records. */
function sandbox(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "astral-cortex-folder-"));
  const saved = VARS.map((k) => [k, process.env[k]] as const);
  for (const k of VARS) delete process.env[k];
  process.env.ASTRAL_ROUTER_MODE = "off";
  newPc(root, "pc-one");
  t.after(() => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function newPc(root: string, name: string): void {
  process.env.LOCALAPPDATA = join(root, name);
}

function withEngine<T>(fn: (e: CortexEngine) => T): T {
  const engine = new CortexEngine();
  try {
    return fn(engine);
  } finally {
    engine.close();
  }
}

/** Made-up records covering every kind of thing a move or restore could lose. */
function seed(): { redactedId: string; folioId: string } {
  return withEngine((e) => {
    const a = e.append({ author_role: "self", source_platform: "manual", title: "Sample bridge note", content: "The sample walrus prefers granite.", project_slug: "sample" });
    e.append({ author_role: "ai", source_platform: "claude", title: "Sample answer", content: "Granite suits a walrus. ünïcödé ✓", project_slug: "sample" });
    e.append({ author_role: "other", source_platform: "manual", title: "Sample quote", content: "Quoted sample line." });
    const gone = e.append({ author_role: "self", source_platform: "manual", title: "Sample to redact", content: "vanishing sample text" });
    e.append({ author_role: "self", source_platform: "manual", title: "Sample private", content: "hidden sample text", private: true });
    e.ingestSession({
      session_id: "sample-session",
      source_app: "claude-code",
      turns: [{ occurred_at: AT, turn_index: 0, author_role: "self", content: "sample turn zero" }, { occurred_at: AT, turn_index: 1, author_role: "ai", content: "sample turn one" }],
    });
    e.redact(gone.engram_id);
    e.anchorBatch();
    e.saveResearch({ idempotency_key: "sample-research", source_app: "claude", title: "Sample research", user_prompt: "sample question", research_body: "sample finding", sources: ["https://example.com/a"], project_slug: "sample" });
    const folio = e.createFolio({
      slug: "sample-folio",
      title: "Sample folio",
      intent: "research",
      project_slug: "sample",
      sections: [{ id: "s", heading: "Owner", author_scope: "self", lines: [{ text: "Walrus prefers granite", citations: [a.engram_id] }] }],
    });
    e.index.logAudit({ timestamp: "2026-01-01T00:00:00.000Z", client_id: "sample", tier: "read", tool_or_resource: "cortex_search", allowed: true, reason: "ok", returned_ids: [a.engram_id] });
    e.index.setWritingOff(true);
    return { redactedId: gone.engram_id, folioId: folio.folio_id };
  });
}

function snapshot() {
  return withEngine((e) => ({
    chains: e.verifyChains(),
    counts: e.index.getCounts(),
    state: e.index.exportState(),
    walrus: e.index.search({ query: "walrus" }).map((h) => h.engram_id).sort(),
    records: e.ledger.readAll(),
  }));
}

function cli(args: string[], input?: string) {
  const r = spawnSync(process.execPath, [CLI, ...args], { env: process.env, input, encoding: "utf8" });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

test("folder: default, setting and environment decide in that order, and the index never sits with the records", (t) => {
  const root = sandbox(t);
  assert.deepEqual([resolveCortexConfig().homeDir, resolveCortexConfig().homeSource], [defaultHomeDir(), "default"]);
  assert.equal(resolveCortexConfig().dbPath, join(defaultHomeDir(), "index", "cortex.sqlite"));

  const chosen = join(root, "vault", "99-System", "Cortex");
  useHome(chosen);
  const cfg = resolveCortexConfig();
  assert.deepEqual([cfg.homeDir, cfg.homeSource], [chosen, "setting"]);
  assert.ok(cfg.dbPath.startsWith(defaultHomeDir()));
  withEngine((e) => e.append({ author_role: "self", source_platform: "manual", title: "t", content: "c" }));
  assert.equal(listFiles(join(root, "vault")).some((f) => f.includes("sqlite")), false);

  process.env.ASTRAL_CORTEX_HOME = join(root, "from-env");
  assert.deepEqual([resolveCortexConfig().homeDir, resolveCortexConfig().homeSource], [join(root, "from-env"), "environment"]);
  assert.throws(() => moveHome(join(root, "elsewhere")), /ASTRAL_CORTEX_HOME is set/);
});

test("folder: a missing folder or a broken setting stops Cortex instead of starting an empty one", (t) => {
  const root = sandbox(t);
  writeSavedHome(join(root, "unplugged", "Cortex"));
  assert.throws(() => new CortexEngine(), /is not there/);
  assert.equal(existsSync(join(root, "unplugged")), false);
  writeFileSync(settingsPath(), "{ broken");
  assert.throws(() => new CortexEngine(), /Cannot read the Cortex folder setting/);
  useHome(join(root, "fixed"));
  assert.equal(resolveCortexConfig().homeDir, join(root, "fixed"));
});

test("move: everything arrives, the old folder stays as it was, and its programs stop writing", (t) => {
  const root = sandbox(t);
  seed();
  const before = snapshot();
  const oldHome = defaultHomeDir();
  const oldLedger = readFileSync(join(oldHome, "ledger", PARTITION_FILES.self));
  const stillOpen = new CortexEngine();
  t.after(() => stillOpen.close());

  const target = join(root, "vault", "99-System", "Cortex");
  const report = moveHome(target);
  assert.equal(report.caught_up.carried, 0);
  assert.deepEqual(snapshot(), before);
  assert.equal(resolveCortexConfig().homeDir, target);
  assert.deepEqual(readFileSync(join(oldHome, "ledger", PARTITION_FILES.self)), oldLedger);
  assert.ok(existsSync(join(oldHome, MOVED_MARKER)));
  assert.equal(existsSync(join(target, MOVED_MARKER)), false);
  assert.throws(() => stillOpen.append({ author_role: "self", source_platform: "manual", title: "t", content: "late" }), /Cortex has moved/);
  assert.deepEqual(readdirSync(dirname(target)), ["Cortex"]);
});

test("move: refuses unsafe targets and damaged records, and changes nothing", (t) => {
  const root = sandbox(t);
  seed();
  mkdirSync(join(root, "repo", ".git"), { recursive: true });
  mkdirSync(join(root, "full"));
  writeFileSync(join(root, "full", "note.md"), "x");
  assert.throws(() => moveHome(join(root, "repo", "data")), /inside the Git repository/);
  assert.throws(() => useHome(join(root, "repo", "data")), /inside the Git repository/);
  assert.throws(() => moveHome(join(root, "full")), /is not empty/);
  assert.throws(() => useHome(join(root, "full")), /no Cortex records/);
  assert.throws(() => moveHome(join(defaultHomeDir(), "inner")), /cannot be the current one/);

  const file = join(defaultHomeDir(), "ledger", PARTITION_FILES.self);
  writeFileSync(file, readFileSync(file, "utf8").replace("prefers granite", "prefers marble"));
  assert.throws(() => moveHome(join(root, "new")), /do not verify/);
  assert.equal(existsSync(join(root, "new")), false);
  assert.equal(resolveCortexConfig().homeSource, "default");
  assert.equal(existsSync(join(defaultHomeDir(), MOVED_MARKER)), false);
});

test("catch-up: brings over what an older program wrote after the move, once", (t) => {
  const root = sandbox(t);
  seed();
  const oldHome = defaultHomeDir();
  const target = join(root, "vault", "Cortex");
  moveHome(target);

  // An older version does not know the marker and keeps going in the old folder.
  rmSync(join(oldHome, MOVED_MARKER));
  const older = new CortexEngine({ homeDir: oldHome });
  older.index.setWritingOff(false);
  const first = older.append({ author_role: "self", source_platform: "manual", title: "Late sample", content: "late walrus" });
  older.append({ author_role: "ai", source_platform: "claude", title: "Late answer", content: "late reply", synapses: [{ target_id: first.engram_id, relation: "provenance", weight: 1 }] });
  older.ingestSession({ session_id: "both", source_app: "claude-code", turns: [{ occurred_at: AT, turn_index: 0, author_role: "self", content: "seen by both" }] });
  const shared = older.ledger.readAll().find((e) => e.title === "Sample bridge note");
  older.redact(shared!.engram_id);
  older.close();
  withEngine((e) => {
    e.append({ author_role: "self", source_platform: "manual", title: "New sample", content: "written in the new folder" });
    e.ingestSession({ session_id: "both", source_app: "claude-code", turns: [{ occurred_at: AT, turn_index: 0, author_role: "self", content: "seen by both" }] });
  });

  const report = catchUp(oldHome);
  assert.deepEqual([report.carried, report.redacted, report.needs_review], [2, 1, []]);
  withEngine((e) => {
    assert.ok(e.verifyChains().every((r) => r.valid));
    const late = e.ledger.readAll().filter((r) => r.title.startsWith("Late"));
    assert.equal(late.length, 2);
    const [question, answer] = [late.find((r) => r.author_role === "self")!, late.find((r) => r.author_role === "ai")!];
    assert.equal(answer.synapses[0].target_id, question.engram_id);
    assert.deepEqual(e.index.search({ query: "late walrus" }).map((h) => h.engram_id).includes(question.engram_id), true);
    assert.equal(e.ledger.getById(shared!.engram_id)!.content, null);
    assert.equal(e.index.getCounts().total, e.ledger.readAll().length);
  });
  assert.deepEqual([catchUp(oldHome).carried, catchUp(oldHome).redacted], [0, 0]);
});

test("archive: a full round trip to a new PC brings back the records, their state and the vault", (t) => {
  const root = sandbox(t);
  const vault = join(root, "vault");
  mkdirSync(join(vault, "00-Inbox"), { recursive: true });
  mkdirSync(join(vault, ".obsidian"));
  writeFileSync(join(vault, "Home.md"), "# Sample ünïcödé\r\n");
  writeFileSync(join(vault, ".obsidian", "app.json"), "{}");
  writeFileSync(join(vault, "cache.sqlite"), "live database");
  const home = join(vault, "99-System", "Cortex");
  useHome(home);
  process.env.ASTRAL_CORTEX_VAULT = vault;
  const { redactedId } = seed();
  const before = snapshot();

  const out = join(root, "drive");
  const report = exportArchive(out, { vaultDir: vault });
  assert.deepEqual([report.records, report.vault_included, report.skipped], [9, true, ["cache.sqlite"]]);
  assert.deepEqual(readdirSync(out).length, 1);
  const names = new AdmZip(report.archive).getEntries().map((e) => e.entryName);
  assert.equal(names.some((n) => /sqlite/.test(n)), false);
  assert.equal(names.some((n) => n.startsWith("vault/99-System/Cortex")), false);
  assert.equal(readFileSync(report.archive).includes("vanishing sample text"), false);

  delete process.env.ASTRAL_CORTEX_VAULT;
  newPc(root, "pc-two");
  const newVault = join(root, "new-vault");
  const restored = restoreArchive(report.archive, { vaultDir: newVault });
  assert.equal(restored.home, join(newVault, "99-System", "Cortex"));
  assert.equal(restored.in_use, true);
  assert.deepEqual(readFileSync(join(newVault, "Home.md")), readFileSync(join(vault, "Home.md")));
  assert.ok(existsSync(join(newVault, "00-Inbox")));
  assert.ok(existsSync(join(newVault, ".obsidian", "app.json")));

  const after = snapshot();
  assert.deepEqual(after.chains, before.chains);
  assert.deepEqual(after.counts, before.counts);
  assert.deepEqual(after.walrus, before.walrus);
  assert.deepEqual(after.records, before.records);
  assert.equal(after.state.settings.writing_off, "true");
  assert.deepEqual(after.state.proposals, before.state.proposals);
  assert.deepEqual(after.state.audit, before.state.audit);
  const moved = before.state.folios.map((f) => ({ ...f, export_path: f.export_path!.replace(vault, newVault) }));
  assert.deepEqual(after.state.folios, moved);
  assert.ok(existsSync(after.state.folios[0].export_path!));
  assert.equal(after.records.find((r) => r.engram_id === redactedId)!.content, null);
  // The rebuilt index still recognises what it has already stored.
  withEngine((e) => assert.equal(e.ingestSession({ session_id: "sample-session", source_app: "claude-code", turns: [{ occurred_at: AT, turn_index: 0, author_role: "self", content: "sample turn zero" }] }).skipped_duplicates, 1));
});

test("archive: restore refuses anything that is not whole, or a folder that is not empty", (t) => {
  const root = sandbox(t);
  seed();
  const { archive } = exportArchive(join(root, "out"));
  mkdirSync(join(root, "full"));
  writeFileSync(join(root, "full", "keep.md"), "mine");
  assert.throws(() => restoreArchive(archive, { homeDir: join(root, "full") }), /is not empty/);
  assert.equal(readFileSync(join(root, "full", "keep.md"), "utf8"), "mine");
  assert.throws(() => restoreArchive(archive, { vaultDir: join(root, "v") }), /has no vault/);

  const tamper = (name: string, change: (zip: AdmZip) => void) => {
    const zip = new AdmZip(archive);
    change(zip);
    const path = join(root, name);
    zip.writeZip(path);
    return path;
  };
  const ledgerEntry = `cortex/ledger/${PARTITION_FILES.ai}`;
  const edited = tamper("edited.zip", (z) => z.updateFile(ledgerEntry, Buffer.from("{}\n")));
  assert.throws(() => restoreArchive(edited, { homeDir: join(root, "r") }), /damaged/);
  const extra = tamper("extra.zip", (z) => z.addFile("vault/extra.md", Buffer.from("x")));
  assert.throws(() => restoreArchive(extra, { homeDir: join(root, "r") }), /does not list|do not list|not list/);
  const escape = tamper("escape.zip", (z) => {
    const m = JSON.parse(z.readAsText("manifest.json"));
    m.files.push({ path: "vault/../../escape.md", size: 0, sha256: "", modified_ms: 0 });
    z.updateFile("manifest.json", Buffer.from(JSON.stringify(m)));
  });
  assert.throws(() => restoreArchive(escape, { homeDir: join(root, "r") }), /Unsafe path/);
  assert.equal(existsSync(join(root, "r")), false);

  // A Cortex that already has records is not switched by a restore.
  const second = restoreArchive(archive, { homeDir: join(root, "r") });
  assert.equal(second.in_use, false);
  assert.equal(resolveCortexConfig().homeSource, "default");
});

test("archive: encrypted records need their key, and Windows-locked ones say so", (t) => {
  const root = sandbox(t);
  process.env.ASTRAL_CORTEX_KEY_REF = "sample-key-ref";
  seed();
  const report = exportArchive(join(root, "out"));
  assert.match(report.warning!, /encrypted/);
  assert.equal(new AdmZip(report.archive).readAsText("manifest.json").includes("sample-key-ref"), false);
  newPc(root, "pc-two");
  delete process.env.ASTRAL_CORTEX_KEY_REF;
  assert.throws(() => restoreArchive(report.archive, { homeDir: join(root, "r") }), /Set ASTRAL_CORTEX_KEY_REF/);
  process.env.ASTRAL_CORTEX_KEY_REF = "sample-key-ref";
  assert.equal(restoreArchive(report.archive, { homeDir: join(root, "r") }).records, 9);

  // Stand-in for records written with Windows DPAPI by another account.
  const zip = new AdmZip(report.archive);
  const manifest = JSON.parse(zip.readAsText("manifest.json"));
  const locked = Buffer.from("dpapi:c2FtcGxl\n");
  const file = manifest.files.find((f: { path: string }) => f.path === `cortex/ledger/${PARTITION_FILES.self}`);
  Object.assign(file, { size: locked.length, sha256: createHash("sha256").update(locked).digest("hex") });
  manifest.at_rest = "dpapi";
  zip.updateFile(file.path, locked);
  zip.updateFile("manifest.json", Buffer.from(JSON.stringify(manifest)));
  zip.writeZip(join(root, "locked.zip"));
  assert.throws(() => restoreArchive(join(root, "locked.zip"), { homeDir: join(root, "r2") }), /locked to the Windows account/);
  assert.equal(existsSync(join(root, "r2")), false);
});

test("index: rebuilds from the ledger after it is lost or damaged", (t) => {
  sandbox(t);
  seed();
  const before = snapshot();
  const db = defaultDbPath(defaultHomeDir());
  withEngine((e) => e.index.rebuild([]));
  assert.equal(rebuildCurrentIndex().note, null);
  assert.deepEqual(snapshot(), before);

  for (const s of ["", "-wal", "-shm"]) rmSync(db + s, { force: true });
  const lost = rebuildCurrentIndex();
  assert.match(lost.note!, /not in the records/);
  assert.deepEqual(snapshot().walrus, before.walrus);

  for (const s of ["-wal", "-shm"]) rmSync(db + s, { force: true });
  writeFileSync(db, "this is not a database, it is a sample of a damaged file".repeat(20));
  const damaged = rebuildCurrentIndex();
  assert.ok(existsSync(damaged.damaged_index_kept_as!));
  withEngine((e) => assert.deepEqual([e.index.getReadingOff(), e.index.getWritingOff(), e.index.getCounts().total], [true, true, 9]));
});

test("command line: status, ipc and the hook all follow the chosen folder", (t) => {
  const root = sandbox(t);
  const chosen = join(root, "my vault", "Cortex");
  assert.equal(cli(["home", "use", chosen]).status, 0);
  const hook = cli(["ingest-hook", "--session", "s1", "--source", "router"], JSON.stringify({ turns: [{ occurred_at: AT, turn_index: 0, author_role: "self", content: "sample hook turn" }] }));
  assert.equal(hook.status, 0, hook.err);
  assert.ok(existsSync(join(chosen, "ledger", PARTITION_FILES.self)));
  const status = JSON.parse(cli(["status"]).out);
  assert.deepEqual([status.config.homeDir, status.config.homeChosenBy, status.ledger.self, status.counts.total], [chosen, "setting", 1, 1]);
  const ipc = cli(["ipc"], `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "spine_snapshot", params: { shelf: "saved" } })}\n`);
  assert.match(ipc.out, /"total_nodes":1/);
  const mcp = cli(["mcp"], [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "sample", version: "1" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "cortex_search", arguments: { query: "sample hook", shelf: "all" } } },
  ].map((m) => JSON.stringify(m)).join("\n") + "\n");
  assert.match(mcp.out, /sample hook turn/);
  assert.match(cli(["home", "move"]).err, /Usage/);
  appendFileSync(join(chosen, "ledger", PARTITION_FILES.self), "not a record\n");
  assert.equal(cli(["export", join(root, "out")]).status, 1);
  assert.equal(existsSync(join(root, "out")), false);
});
