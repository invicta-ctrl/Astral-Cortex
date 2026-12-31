// Cleaning while other programs save, what is left of a key in the index file, and a stop halfway. Made-up records only.
import { it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CortexEngine } from "../src/engine.js";
import { cleanKeys } from "../src/clean-keys.js";
import { PartitionedLedger } from "../src/ledger/store.js";

const BODY = "a1B2c3D4e5F6g7H8j9K0a1B2c3D4e5F6g7H8";
const KEY = ["gh", "p_", BODY].join("");

function rig() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-clean-safe-"));
  const engine = new CortexEngine({ homeDir: join(dir, "home") });
  /** As an older build saved it: the ledger's own append cleans nothing. */
  const older = (title: string, content: string, role: "self" | "ai" | "other" = "self") => {
    const saved = engine.ledger.append({ author_role: role, shelf: "saved", source_platform: "claude", title, content, tags: ["layer:ai-session"] });
    engine.index.indexEngram(saved);
    return saved;
  };
  return { dir, engine, older, close: () => { engine.close(); rmSync(dir, { recursive: true, force: true }); } };
}

it("loses nothing that three other programs save while it cleans, and none of them has to give up", { timeout: 120_000 }, async () => {
  const { engine, older, close } = rig();
  try {
    for (let i = 0; i < 600; i++) older(`note ${i}`, `${i % 3 === 0 ? `it holds ${KEY} ` : ""}${"made up ".repeat(200)}`);
    const store = new URL("../src/ledger/store.js", import.meta.url).href;
    const dir = dirname(engine.ledger.partitionPath("self"));
    const children = [0, 1, 2].map((n) => {
      const script = `const { PartitionedLedger } = await import(${JSON.stringify(store)});
        const ledger = new PartitionedLedger(${JSON.stringify(dir)});
        console.log("ready");
        for (let i = 0; i < 100; i++) ledger.append({ author_role: "self", source_platform: "claude", title: "meanwhile ${n} " + i, content: "x" });`;
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
      return { ready: new Promise((done) => child.stdout.once("data", done)), end: new Promise<number | null>((done) => child.on("exit", done)) };
    });
    await Promise.all(children.map((c) => c.ready));
    const report = cleanKeys(engine, true);
    assert.equal(report.cleaned, 200);
    assert.deepEqual(await Promise.all(children.map((c) => c.end)), [0, 0, 0]);
    const after = engine.ledger.readPartition("self");
    assert.equal(after.filter((e) => e.title.startsWith("meanwhile ")).length, 300);
    assert.equal(after.length, 600 + 200 + 300);
    assert.equal(new Set(after.map((e) => e.engram_id)).size, after.length);
    assert.ok(engine.verifyChains().every((c) => c.valid));
    assert.equal(cleanKeys(engine, false).with_keys, 0);
  } finally {
    close();
  }
});

it("leaves no trace of a key in the index file, its log or the ledger", () => {
  const { engine, older, close } = rig();
  try {
    older(`title ${KEY}`, `text ${KEY}`);
    older("by a tool", `text ${KEY}`, "other");
    for (let i = 0; i < 50; i++) older(`plain ${i}`, "nothing here");
    assert.equal(cleanKeys(engine, true).index_wiped, true);
    const files = [engine.config.dbPath, `${engine.config.dbPath}-wal`, ...(["self", "ai", "other"] as const).map((role) => engine.ledger.partitionPath(role))];
    // The search table splits words at "_" and lowers them, so the part after the prefix is what to look for.
    for (const file of files.filter((f) => existsSync(f))) assert.ok(!readFileSync(file, "latin1").toLowerCase().includes(BODY.toLowerCase().slice(0, 16)), file);
  } finally {
    close();
  }
});

it("puts the index right at the next run when it stopped after the ledger and before the index", () => {
  const { engine, older, close } = rig();
  try {
    const old = older("note", `text ${KEY}`);
    engine.ledger.replaceCleaned("self", new Set([old.engram_id]), (e) => ({ author_role: "self", source_platform: "claude", title: e.title, content: "text without it" }));
    assert.equal(engine.index.listRecordMarks().get(old.engram_id)!.redacted, false);
    const report = cleanKeys(engine, true);
    assert.deepEqual([report.cleaned, report.index_wiped], [0, true]);
    const marks = engine.index.listRecordMarks();
    assert.equal(marks.get(old.engram_id)!.redacted, true);
    assert.equal(marks.size, 2);
  } finally {
    close();
  }
});

it("takes the lock of a program that is gone, waits for one that runs, and removes only its own", () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-lock-"));
  try {
    const ledger = new PartitionedLedger(dir);
    const lock = join(dir, ".append.lock");
    writeFileSync(lock, JSON.stringify({ pid: 2 ** 30, ts: Date.now() }));
    assert.equal(ledger.withWriteLock(() => 1), 1);
    assert.ok(!existsSync(lock));
    // Cut off while it was being written, some time ago.
    writeFileSync(lock, "");
    utimesSync(lock, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    assert.equal(ledger.withWriteLock(() => 2), 2);
    // Another program's lock, put there while ours was held, stays.
    const theirs = JSON.stringify({ pid: process.pid, ts: 1 });
    ledger.withWriteLock(() => writeFileSync(lock, theirs));
    assert.equal(readFileSync(lock, "utf8"), theirs);
    // A program that still runs is not taken for dead after half a minute.
    utimesSync(lock, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    assert.throws(() => ledger.withWriteLock(() => 3), /Timed out waiting/);
    assert.equal(readFileSync(lock, "utf8"), theirs);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
