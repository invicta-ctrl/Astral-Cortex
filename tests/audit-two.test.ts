// What the second audit of 2026-12-30 found. Every record and "key" here is made up, and keys are built from pieces.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanKeys } from "../src/clean-keys.js";
import { CortexEngine } from "../src/engine.js";
import { PartitionedLedger } from "../src/ledger/store.js";
import type { AppendEngramInput } from "../src/ledger/store.js";
import { removeSecrets } from "../src/secrets.js";
import { syncCortexCloud } from "../src/sync/cloud.js";
import { PRIVATE_STAYS, rule } from "../src/sync/outbound.js";

const KEY = `${"gh" + "p_"}a1B2c3D4e5F6g7H8j9K0a1B2c3D4e5F6g7H8`;
const R = "a1B2c3D4e5F6g7H8j9K0".repeat(2);
const CRANE = "The crane needs a new cable before the next lift.";

/** A made-up home and a server that remembers what it was given. */
function rig() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-audit-"));
  mkdirSync(join(dir, "ai"), { recursive: true });
  const engine = new CortexEngine({ homeDir: join(dir, "home") });
  const held = { engrams: {} as Record<string, string>, folios: {} as Record<string, string> };
  const pushed: any[] = [];
  const sent: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    sent.push(`${url} ${String(init?.body ?? "")}`);
    if (url.endsWith("/outbox")) return Response.json({ items: [] });
    if (url.endsWith("/state")) return Response.json({ sync_hash: "", rule: 1 });
    if (url.endsWith("/manifest")) return Response.json({ ...held, digests: {} });
    const body = JSON.parse(String(init?.body));
    pushed.push(body);
    for (const e of body.engrams ?? []) held.engrams[e.engram_id] = e.sha256;
    for (const f of body.folios ?? []) held.folios[f.project_slug] = f.sha256;
    for (const e of body.engrams ?? []) if (e.redacted) held.engrams[e.engram_id] = "withdrawn";
    return Response.json({ ok: true });
  }) as typeof fetch;
  return {
    dir, engine, held, sent,
    /** As an older build saved it: the ledger's own append cleans nothing. */
    old(more: Partial<AppendEngramInput> = {}) {
      const saved = engine.ledger.append({ author_role: "self", shelf: "kept", source_platform: "claude", source_app: "claude-code", title: "Crane", content: CRANE, ...more });
      engine.index.indexEngram(saved);
      return saved;
    },
    folio(slug: string, lines: Array<[string, string]>) {
      engine.createFolio({ slug, title: slug, intent: "research", sections: [{ id: "s", heading: "Findings", author_scope: "mixed", lines: lines.map(([text, id]) => ({ text, citations: [id] })) }] });
    },
    async sync(opts: { dryRun?: boolean; allowWithdraw?: boolean } = {}) {
      pushed.length = 0;
      sent.length = 0;
      const report = await syncCortexCloud(engine, { baseUrl: "https://cortex.example.test", token: "t".repeat(32), aiSessionsDir: join(dir, "ai"), fetchImpl, allowWithdraw: true, ...opts });
      return { report, folios: pushed.flatMap((p) => p.folios ?? []) as any[], engrams: pushed.flatMap((p) => p.engrams ?? []) as any[] };
    },
    close() {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("1. a cleaned copy stands for its original in the cloud", () => {
  it("keeps a folio up after clean-keys, citing the copy, and takes it down when the owner redacts the note", async () => {
    const r = rig();
    try {
      const note = r.old({ content: `${CRANE} token ${KEY}` });
      r.folio("crane", [[CRANE, note.engram_id]]);
      await r.sync();
      assert.ok(r.held.folios.fol_crane && r.held.folios.fol_crane !== "withdrawn");
      cleanKeys(r.engine, true);
      const copy = r.engine.ledger.readAll().find((e) => e.version_of === note.engram_id)!;

      const after = await r.sync();
      assert.deepEqual(after.report.to_withdraw.map((n) => n.id), [note.engram_id]);
      assert.equal(after.report.refused.folios, 0);
      const up = after.folios.find((f) => f.project_slug === "fol_crane");
      assert.ok(up && up.markdown.includes(copy.engram_id) && !up.markdown.includes(note.engram_id), "the folio cites the copy");
      assert.notEqual(r.held.folios.fol_crane, "withdrawn");

      // The owner redacts the note on purpose, by the ID the folio file still shows.
      r.engine.redact(note.engram_id);
      assert.equal(r.engine.ledger.getById(copy.engram_id)!.redacted, true);
      const last = await r.sync();
      assert.ok(last.report.to_withdraw.some((n) => n.id === "fol_crane"));
      assert.equal(r.held.folios.fol_crane, "withdrawn");
    } finally {
      r.close();
    }
  });

  it("still takes a folio down at once when its note is redacted without any cleaning", async () => {
    const r = rig();
    try {
      const note = r.old();
      r.folio("crane", [[CRANE, note.engram_id]]);
      await r.sync();
      r.engine.redact(note.engram_id);
      await r.sync();
      assert.equal(r.held.folios.fol_crane, "withdrawn");
    } finally {
      r.close();
    }
  });
});

describe("2. the write lock", () => {
  const ledgerIn = (now?: () => number) => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-lock-"));
    const ledger = new PartitionedLedger(dir, null, { lockWaitMs: 200, now });
    const add = () => ledger.append({ author_role: "self", source_platform: "claude", title: "made up", content: "x" });
    return { dir, ledger, add, lock: join(dir, ".append.lock"), close: () => rmSync(dir, { recursive: true, force: true }) };
  };

  it("is never taken from a process that still runs, however long it holds it", () => {
    const { add, lock, close } = ledgerIn(() => Date.now() + 3_600_000);
    try {
      writeFileSync(lock, JSON.stringify({ pid: process.pid, ts: Date.now() }));
      assert.throws(add, (err: Error) => err.message.includes(lock) && err.message.includes(`process ${process.pid}`));
      assert.ok(existsSync(lock), "the lock was taken away");
    } finally {
      close();
    }
  });

  it("is taken from a process that is gone, and only from one that is gone, however old the file says it is", () => {
    const { add, lock, close } = ledgerIn();
    try {
      const gone = spawnSync(process.execPath, ["-e", ""]).pid!;
      writeFileSync(lock, JSON.stringify({ pid: gone, ts: Date.now() }));
      add();
      // A clock that stepped, or a sleep, can make a living lock look older than this boot.
      writeFileSync(lock, JSON.stringify({ pid: process.pid, ts: 0 }));
      utimesSync(lock, new Date(0), new Date(0));
      assert.throws(add, /Delete that file only if no Cortex program is running/);
    } finally {
      close();
    }
  });

  it("is not held to encrypt again what did not change", () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-lines-"));
    try {
      const ledger = new PartitionedLedger(dir, "made-up-key-ref");
      const ids = [1, 2, 3].map((i) => ledger.append({ author_role: "self", source_platform: "claude", title: `n${i}`, content: "x" }).engram_id);
      const lines = () => readFileSync(ledger.partitionPath("self"), "utf8").trimEnd().split("\n");
      const before = lines();
      ledger.redact(ids[1]!);
      const after = lines();
      assert.deepEqual([after[0], after[2]], [before[0], before[2]]);
      assert.notEqual(after[1], before[1]);
      assert.ok(ledger.verifyPartition("self").valid);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("3. links follow a cleaned copy", () => {
  it("points links and bonds at the copy, also after the index is rebuilt", () => {
    const r = rig();
    try {
      const note = r.old({ content: `${CRANE} token ${KEY}` });
      const other = r.engine.append({ author_role: "ai", source_platform: "claude", title: "answer", content: "Order the cable.", synapses: [{ target_id: note.engram_id, relation: "provenance", weight: 1 }] });
      r.engine.index.noteUsedTogether(note.engram_id, other.engram_id);
      cleanKeys(r.engine, true);
      const copy = r.engine.ledger.readAll().find((e) => e.version_of === note.engram_id)!;
      const links = () => [
        r.engine.index.getWrittenNeighbors(other.engram_id).map((l) => [l.source_id, l.target_id].sort().join()),
        r.engine.index.listBonds().map((b) => [b.a, b.b].join()),
      ];
      const expected = [[[other.engram_id, copy.engram_id].sort().join()], [[other.engram_id, copy.engram_id].sort().join()]];
      assert.deepEqual(links(), expected);
      r.engine.index.rebuild(r.engine.ledger.readAll());
      assert.deepEqual(links(), expected);
      assert.ok(r.engine.verifyChains().every((c) => c.valid));
    } finally {
      r.close();
    }
  });
});

describe("4. a torn last line", () => {
  it("is skipped and reported, set aside rather than deleted, and nothing is glued to it", () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-torn-"));
    try {
      const ledger = new PartitionedLedger(dir);
      const add = (title: string) => ledger.append({ author_role: "self", source_platform: "claude", title, content: "x" });
      const first = add("one");
      add("two");
      const file = ledger.partitionPath("self");
      const torn = '{"engram_id":"eng_cut","title":"made up and cut o';
      appendFileSync(file, torn, "utf8");

      assert.equal(ledger.readPartition("self").length, 2);
      const report = ledger.verifyPartition("self");
      assert.ok(!report.valid && report.errors.some((e) => /last line/.test(e)), "not reported");

      add("three");
      assert.deepEqual(ledger.readPartition("self").map((e) => e.title), ["one", "two", "three"]);
      assert.ok(ledger.verifyPartition("self").valid);
      const aside = readdirSync(dir).filter((f) => f.startsWith("engrams_self.ndjson.torn"));
      assert.equal(aside.length, 1);
      assert.ok(readFileSync(join(dir, aside[0]!), "utf8").includes(torn));

      appendFileSync(file, torn, "utf8");
      ledger.redact(first.engram_id);
      assert.equal(ledger.readPartition("self").length, 3);
      assert.ok(readdirSync(dir).filter((f) => f.startsWith("engrams_self.ndjson.torn")).some((f) => readFileSync(join(dir, f), "utf8").split(torn).length > 1));
      assert.ok(ledger.verifyPartition("self").valid);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("5. a folio over 64 KB", () => {
  it("is held and listed, and only that one", async () => {
    const r = rig();
    try {
      const note = r.old();
      r.folio("small", [[CRANE, note.engram_id]]);
      r.folio("big", Array.from({ length: 1500 }, () => [CRANE, note.engram_id] as [string, string]));
      const { report, folios } = await r.sync();
      assert.deepEqual(folios.map((f) => f.project_slug), ["fol_small"]);
      assert.deepEqual(report.heavy_folios, ["fol_big"]);
    } finally {
      r.close();
    }
  });
});

describe("6. the key finder", () => {
  const flagged = (text: string) => {
    const out = removeSecrets(text);
    return out.removed.length + out.unsure.length > 0;
  };

  it("sees a password, token or secret after any word, and below its column in a table", () => {
    for (const text of ["config password: Hunter2x9!", "settings password = Hunter2x9!", "cache secret: Hunter2x9!", "config token: Hunter2x9!"]) assert.ok(flagged(text), text);
    const table = "| Service | Password |\n|---|---|\n| deploy | Hunter2x9! |\n";
    assert.equal(removeSecrets(table).text, table);
    assert.ok(removeSecrets(table).unsure.length, "table row");
    assert.deepEqual(removeSecrets("| Step | Token |\n|---|---|\n| one | string |\n").unsure, []);
  });

  it("takes a random value that starts like a path, and leaves a real path", () => {
    for (const lead of ["/", "./", "~/"]) {
      const out = removeSecrets(`secret: ${lead}${R}`);
      assert.ok(out.removed.length && !out.text.includes(R.slice(0, 12)), lead);
    }
    for (const text of [`secret: /${R.slice(0, 12)}/${R.slice(12, 30)}`, `api key: ~/${R.slice(0, 9)}/${R.slice(9, 24)}`]) assert.ok(removeSecrets(text).removed.length, text.slice(0, 12));
    for (const text of ["token: ./keys/dev/token.json", "secret: /etc/app2/secrets", "api key: ~/.config/app2/key.pem", "token: /var/lib/app2/Q7x9"]) assert.deepEqual(removeSecrets(text), { text, removed: [], unsure: [] }, text);
  });

  it("holds back a password-like value alone on the line after a key word", () => {
    for (const text of ["password\nHunter2x9!\nthen sign in", "API key\n`Ab3dEf9!x`", "the token\n  Zq8#mmp2\n"]) {
      const out = removeSecrets(text);
      assert.deepEqual([out.text, out.removed], [text, []]);
      assert.ok(out.unsure.length, text);
    }
    for (const text of ["Keep the token\nAuthenticationMiddlewareV2 handles it.", "password\nreset", "API key\nSee step 2 below"]) assert.deepEqual(removeSecrets(text).unsure, [], text);
  });

  it("leaves a public fingerprint, and only holds back a code or signature in a link", () => {
    const print = `SSH key: ${"SHA256:"}nThbg6kXUpJWGl7E1IGOCspRomTxdCARLviKw6E5SY8`;
    assert.deepEqual(removeSecrets(print), { text: print, removed: [], unsure: [] });
    for (const text of [`https://app.example.net/cb?code=${R}&state=1`, `https://files.example.net/a.zip?sig=${R}`]) {
      const out = removeSecrets(text);
      assert.deepEqual([out.text, out.removed], [text, []]);
      assert.ok(out.unsure.length, text);
    }
  });
});

describe("7. private records stay, until the owner says otherwise", () => {
  const card = (name: string) => JSON.stringify({ artifact_type: "doc", location: `ai-sessions/artifacts/site/${name}`, sha256: "a".repeat(64), summary: name });

  /** Every kind of record that stays, kept and saved, with folios that cite and quote them. */
  function seed(r: ReturnType<typeof rig>) {
    const mine = r.engine.append({ author_role: "self", source_platform: "claude", title: "Crane", content: CRANE });
    const ids: string[] = [];
    const add = (name: string, shelf: "kept" | "saved", more: Partial<AppendEngramInput>) => {
      const e = r.engine.append({ author_role: "self", shelf, source_platform: "claude", title: `zzleak ${name} ${shelf}`, content: `zzleak the ${name} ${shelf} harbour note was sold to a buyer in the north`, ...more });
      ids.push(e.engram_id);
      return e;
    };
    for (const shelf of ["kept", "saved"] as const) {
      add("column", shelf, { private: true });
      const marked = add("marked", shelf, { content: `zzleak ${shelf} marked words about the harbour crane #private` });
      const other = add("other", shelf, { author_role: "other" });
      add("people", shelf, { tags: ["person:zzleakname"] });
      r.engine.redact(add("redacted", shelf, {}).engram_id);
      const cardShelf = { author_role: "other" as const, tags: ["layer:artifact"], content: card(`zzleak-${shelf}.md`) };
      add("private card", shelf, { ...cardShelf, private: true });
      add("people card", shelf, { ...cardShelf, project_slug: "people" });
      r.folio(`cites-marked-${shelf}`, [[marked.content!, marked.engram_id]]);
      r.folio(`cites-other-${shelf}`, [[other.content!, other.engram_id]]);
      r.folio(`quotes-marked-${shelf}`, [[marked.content!, mine.engram_id]]);
    }
    return { mine, ids };
  }

  it("is the rule as it stands", () => {
    assert.equal(PRIVATE_STAYS, true);
    assert.equal(rule.privateStays, PRIVATE_STAYS);
  });

  it("sends 0 bytes of records by others, private, redacted or about people, through records, cards and folios", async () => {
    const r = rig();
    try {
      const { mine, ids } = seed(r);
      const { engrams, folios } = await r.sync();
      assert.deepEqual(engrams.map((e) => e.engram_id), [mine.engram_id]);
      assert.deepEqual(folios, []);
      const bytes = r.sent.join("\n");
      assert.ok(!/zzleak/i.test(bytes), "a refused word left");
      for (const id of ids) assert.ok(!bytes.includes(id), "a refused ID left");
    } finally {
      r.close();
    }
  });

  it("withdraws private copies already in the cloud, with the folios resting on or quoting them, after the owner's yes", async () => {
    const r = rig();
    try {
      const mine = r.engine.append({ author_role: "self", source_platform: "claude", title: "Crane", content: CRANE });
      const note = r.engine.append({ author_role: "self", source_platform: "claude", title: "zzleak diary", content: "zzleak a line about the harbour crane was written down here #private" });
      r.folio("diary", [[note.content!, note.engram_id]]);
      r.folio("quoting", [[note.content!, mine.engram_id]]);
      for (let i = 0; i < 10; i++) r.engine.append({ author_role: "self", source_platform: "claude", title: `zzleak more ${i}`, content: "zzleak more #private" });
      rule.privateStays = false;
      const open = await r.sync();
      assert.equal(open.engrams.length, 12);
      assert.deepEqual([open.report.to_withdraw, open.report.held_in_cloud], [[], []]);
      rule.privateStays = PRIVATE_STAYS;

      const dry = await r.sync({ dryRun: true });
      assert.ok(["fol_diary", "fol_quoting", note.engram_id].every((id) => dry.report.to_withdraw.some((n) => n.id === id)), "not listed to withdraw");
      assert.equal(dry.report.held_in_cloud.length, 0);
      const refused = await r.sync({ allowWithdraw: false });
      assert.equal(refused.report.ok, false);
      assert.equal(refused.engrams.length, 0);

      await r.sync();
      assert.deepEqual([r.held.engrams[note.engram_id], r.held.folios.fol_diary, r.held.folios.fol_quoting], ["withdrawn", "withdrawn", "withdrawn"]);
      assert.equal(r.held.engrams[mine.engram_id] === "withdrawn", false);
      assert.ok(!/zzleak/.test(r.sent.join("\n")));
      assert.equal(r.engine.ledger.getById(note.engram_id)!.redacted, false);
    } finally {
      rule.privateStays = PRIVATE_STAYS;
      r.close();
    }
  });
});
