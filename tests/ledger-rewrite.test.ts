// Redaction rewrites a whole partition. It must not lose what another process appends meanwhile, nor leave half a file.
import { it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PartitionedLedger } from "../src/ledger/store.js";

const record = (title: string) => ({ author_role: "self" as const, source_platform: "claude" as const, title, content: "made up ".repeat(250) });

function seeded(count: number) {
  const dir = mkdtempSync(join(tmpdir(), "cortex-rewrite-"));
  const ledger = new PartitionedLedger(dir);
  const ids = Array.from({ length: count }, (_, i) => ledger.append(record(`seed ${i}`)).engram_id);
  return { dir, ledger, ids, file: ledger.partitionPath("self"), close: () => rmSync(dir, { recursive: true, force: true }) };
}

it("keeps every record another process appends while it redacts", async () => {
  const { dir, ledger, ids, close } = seeded(400);
  try {
    const store = new URL("../src/ledger/store.js", import.meta.url).href;
    const script = `const { PartitionedLedger } = await import(${JSON.stringify(store)});
      const ledger = new PartitionedLedger(${JSON.stringify(dir)});
      console.log("ready");
      for (let i = 0; i < 300; i++) ledger.append({ author_role: "self", source_platform: "claude", title: "meanwhile " + i, content: "x" });`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
    let running = true;
    const done = new Promise<number | null>((resolve) => child.on("exit", (code) => { running = false; resolve(code); }));
    await new Promise((resolve) => child.stdout.once("data", resolve));
    let redacted = 0;
    while (running && redacted < ids.length) {
      ledger.redact(ids[redacted++]!);
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(await done, 0);
    const after = ledger.readPartition("self");
    assert.equal(after.filter((e) => e.title.startsWith("meanwhile ")).length, 300);
    assert.equal(after.filter((e) => e.redacted).length, redacted);
    assert.ok(ledger.verifyPartition("self").valid);
  } finally {
    close();
  }
});

it("leaves the old file whole when a rewrite stops halfway", () => {
  const { ledger, ids, file, close } = seeded(3);
  try {
    const before = readFileSync(file, "utf8");
    // The new copy cannot be written: what a full disk or a killed process leaves behind.
    mkdirSync(`${file}.tmp`);
    assert.throws(() => ledger.redact(ids[1]!));
    assert.equal(readFileSync(file, "utf8"), before);
    rmSync(`${file}.tmp`, { recursive: true });

    // Half a copy left by a crash is written over, and nothing of it stays.
    writeFileSync(`${file}.tmp`, before.slice(0, 100), "utf8");
    ledger.redact(ids[1]!);
    assert.ok(!existsSync(`${file}.tmp`));
    assert.ok(ledger.verifyPartition("self").valid);
    assert.deepEqual(ledger.readPartition("self").map((e) => e.redacted), [false, true, false]);
  } finally {
    close();
  }
});
