// The audit of the leak guard: what changes during a run, what a folio quotes, who a pulled note is by, and names of
// records inside tags. Every record is made up and the server is fake.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine } from "../src/engine.js";
import { syncCortexCloud } from "../src/sync/cloud.js";
import type { AppendEngramInput } from "../src/ledger/store.js";

function rig() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-audit-"));
  const ai = join(dir, "ai");
  mkdirSync(join(ai, "digests"), { recursive: true });
  for (const name of ["handoff-pack.md", "workspace-index.md"]) writeFileSync(join(ai, "digests", name), "zzleak words from no record\n", "utf8");
  const engine = new CortexEngine({ homeDir: join(dir, "home") });
  const sent: string[] = [];
  const pushed: any[] = [];
  const server = { outbox: [] as unknown[], holds: {} as Record<string, string>, before: (_what: string) => {} };
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const what = String(input).split("/api/sync/")[1]!;
    sent.push(String(init?.body ?? ""));
    server.before(what);
    if (what === "outbox") return Response.json({ items: server.outbox.splice(0) });
    if (what === "state") return Response.json({ sync_hash: "", rule: 1 });
    if (what === "manifest") return Response.json({ engrams: server.holds, folios: {}, digests: {} });
    if (what === "push") pushed.push(JSON.parse(String(init?.body)));
    return Response.json({ ok: true });
  }) as typeof fetch;
  const add = (title: string, more: Partial<AppendEngramInput> = {}) =>
    engine.append({ shelf: "kept", author_role: "self", source_platform: "claude", source_app: "claude-code", title, content: `${title}.`, ...more });
  return {
    engine, sent, pushed, server, add,
    sync: () => syncCortexCloud(engine, { baseUrl: "https://cortex.example.test", token: "t".repeat(32), aiSessionsDir: ai, fetchImpl }),
    close() {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("Cloud leak guard, audited", () => {
  it("decides again before each chunk: nothing redacted, made private or marked while the run waited is sent", async () => {
    const r = rig();
    try {
      const gone = r.add("zzleak redacted meanwhile");
      const hidden = r.add("zzleak private meanwhile");
      const tagged = r.add("zzleak person meanwhile");
      for (let i = 0; i < 30; i++) r.add(`Own note ${i}`);
      const later = r.add("zzleak redacted between chunks");
      r.server.before = (what) => {
        if (what === "manifest") {
          r.engine.redact(gone.engram_id);
          r.engine.redact(hidden.engram_id);
          r.engine.index.mergeEngramTags(tagged.engram_id, ["person"]);
        }
        if (what === "push" && !r.engine.ledger.getById(later.engram_id)!.redacted) r.engine.redact(later.engram_id);
      };
      const report = await r.sync();
      const bytes = r.sent.join("\n");
      assert.ok(!/zzleak/.test(bytes), "a record refused during the run left");
      assert.equal(report.pushed.engrams, 30);
      assert.match(report.paused ?? "", /changed during this run/);
      assert.ok(!r.pushed.some((p) => "sync_hash" in p), "the next run must not think this one finished");
    } finally {
      r.close();
    }
  });

  it("refuses a folio that quotes a refused record, or cites one the cloud does not hold", async () => {
    const r = rig();
    try {
      r.add("zzleak their letter", { author_role: "other", content: "zzleak the harbour crane was sold to a buyer in the north yesterday" });
      const mine = r.add("My crane note", { content: "The crane needs a new cable before the next lift." });
      const unsent = r.add("A tool note", { shelf: "saved", tags: ["layer:tool"] });
      const folio = (slug: string, text: string, id: string) =>
        r.engine.createFolio({ slug, title: slug, intent: "research", sections: [{ id: "s", heading: "Findings", author_scope: "mixed", lines: [{ text, citations: [id] }] }] });
      folio("honest", "The crane needs a new cable before the next lift.", mine.engram_id);
      folio("quoting", "Note that zzleak the harbour crane was sold to a buyer in the north yesterday", mine.engram_id);
      folio("dangling", "Something from a record the cloud lacks", unsent.engram_id);
      const report = await r.sync();
      assert.deepEqual(r.pushed.at(-1).folios.map((f: any) => f.project_slug), ["fol_honest"]);
      assert.equal(report.refused.folios, 2);
      assert.ok(!/zzleak/.test(r.sent.join("\n")));
    } finally {
      r.close();
    }
  });

  it("sends only the two digests built from allowed records", async () => {
    const r = rig();
    try {
      r.add("A note");
      const report = await r.sync();
      assert.deepEqual(r.pushed.at(-1).digests.map((d: any) => d.name).sort(), ["project-activity.md", "sessions-index.json"]);
      assert.equal(r.pushed.at(-1).rule, 1);
      assert.equal(report.refused.digests, 2);
      assert.ok(!/zzleak/.test(r.sent.join("\n")));
    } finally {
      r.close();
    }
  });

  it("keeps the author the cloud holds for a pulled note, and invents none", async () => {
    const r = rig();
    try {
      const item = (id: number, more: object) => ({ id, op: "save_engram", idempotency_key: `cloud:${id}`, payload_json: JSON.stringify({ title: `Pulled ${id}`, content: `Pulled ${id}.`, ...more }) });
      r.server.outbox = [item(1, { author_role: "self" }), item(2, { author_role: "ai" }), item(3, { author_role: "other" }), item(4, {}), item(5, { author_role: "Self" })];
      await r.sync();
      const roles = Object.fromEntries(r.engine.ledger.readAll().map((e) => [e.title, e.author_role]));
      assert.deepEqual(roles, { "Pulled 1": "self", "Pulled 2": "ai", "Pulled 3": "other" });
    } finally {
      r.close();
    }
  });

  it("counts a record with no text and no redacted mark under its own reason", async () => {
    const r = rig();
    try {
      const note = r.add("Emptied");
      const file = r.engine.ledger.partitionPath("self");
      writeFileSync(file, readFileSync(file, "utf8").replace(`"content":${JSON.stringify(note.content)}`, '"content":null'), "utf8");
      const report = await r.sync();
      assert.equal(report.refused.empty, 1);
      assert.equal(report.refused.invalid, 0);
    } finally {
      r.close();
    }
  });

  it("sends no tag or link that names a record that may not leave", async () => {
    const r = rig();
    try {
      const theirs = r.add("Theirs", { author_role: "other" });
      const mine = r.add("Mine");
      const bare = (id: string) => id.toLowerCase();
      r.add("Points at both", { tags: [`about:${theirs.engram_id}`, `reply-to-${bare(theirs.engram_id)}`, `about:${mine.engram_id}`, "about:eng_unknown", "site"] });
      await r.sync();
      const bytes = r.sent.join("\n");
      assert.ok(!bytes.toLowerCase().includes(bare(theirs.engram_id)));
      assert.ok(!bytes.includes("eng_unknown"));
      assert.deepEqual(r.pushed.flatMap((p) => p.engrams ?? []).find((e: any) => e.title === "Points at both").tags, [`about:${mine.engram_id}`, "site"]);
    } finally {
      r.close();
    }
  });
});
