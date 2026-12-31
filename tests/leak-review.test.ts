// The last review of the leak guard: items that wait for the new Worker, what is blanked without asking and what is
// only listed, the dry run, and the stop before many withdrawals. Every record is made up and the server is fake.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine } from "../src/engine.js";
import { syncCortexCloud, type CloudSyncOptions } from "../src/sync/cloud.js";
import type { AppendEngramInput } from "../src/ledger/store.js";

function rig() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-review-"));
  const engine = new CortexEngine({ homeDir: join(dir, "home") });
  const calls: Array<{ method: string; what: string; body: any }> = [];
  const cloud = { rule: 1 as number | undefined, outbox: [] as any[], engrams: {} as Record<string, string>, folios: {} as Record<string, string>, digests: {} as Record<string, string>, acked: [] as number[] };
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const what = String(input).split("/api/sync/")[1]!;
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method: init?.method ?? "GET", what, body });
    if (what === "outbox") return Response.json({ items: cloud.outbox.filter((o) => !cloud.acked.includes(o.id)) });
    if (what === "outbox/ack") cloud.acked.push(...body.ids);
    if (what === "state") return Response.json({ sync_hash: "", rule: cloud.rule });
    if (what === "manifest") return Response.json({ engrams: cloud.engrams, folios: cloud.folios, digests: cloud.digests });
    if (what === "push") {
      for (const e of body.engrams ?? []) cloud.engrams[e.engram_id] = e.sha256;
      for (const f of body.folios ?? []) cloud.folios[f.project_slug] = f.sha256;
    }
    return Response.json({ ok: true });
  }) as typeof fetch;
  const add = (title: string, more: Partial<AppendEngramInput> = {}) =>
    engine.append({ shelf: "kept", author_role: "self", source_platform: "claude", source_app: "claude-code", title, content: `${title}.`, ...more });
  return {
    engine, cloud, calls, add,
    async sync(more: Partial<CloudSyncOptions> = {}) {
      calls.length = 0;
      const report = await syncCortexCloud(engine, { baseUrl: "https://cortex.example.test", token: "t".repeat(32), aiSessionsDir: join(dir, "ai"), fetchImpl, ...more });
      const pushes = calls.filter((c) => c.what === "push").map((c) => c.body);
      return { report, pushes, blanked: pushes.flatMap((p) => p.engrams ?? []).filter((e: any) => e.redacted).map((e: any) => e.engram_id) as string[] };
    },
    close() {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const item = (id: number, more: object) => ({ id, op: "save_engram", idempotency_key: `cloud:${id}`, payload_json: JSON.stringify({ title: `Pulled ${id}`, content: `Pulled ${id}.`, ...more }) });

describe("Cloud leak guard, last review", () => {
  it("leaves a pulled item with no author in the cloud until the Worker says who wrote it", async () => {
    const r = rig();
    try {
      r.cloud.outbox = [item(1, {}), item(2, { author_role: "Self" }), item(3, { author_role: "ai" })];
      const first = await r.sync();
      assert.equal(first.report.waiting_for_worker, 2);
      assert.deepEqual(r.cloud.acked, [3]);
      assert.deepEqual(r.engine.ledger.readAll().map((e) => [e.title, e.author_role]), [["Pulled 3", "ai"]]);
      r.cloud.outbox = [item(1, { author_role: "self" }), item(2, { author_role: "ai" })];
      assert.equal((await r.sync()).report.waiting_for_worker, 0);
      assert.deepEqual(r.engine.ledger.readAll().map((e) => [e.title, e.author_role]).sort(), [["Pulled 1", "self"], ["Pulled 2", "ai"], ["Pulled 3", "ai"]]);
    } finally {
      r.close();
    }
  });

  it("sends nothing new to a Worker that has not been updated, but still blanks what must go", async () => {
    const r = rig();
    try {
      const hidden = r.add("Gets hidden");
      await r.sync();
      r.engine.redact(hidden.engram_id);
      r.add("Waits for the Worker");
      r.cloud.rule = undefined;
      const old = await r.sync();
      assert.equal(old.report.worker_ready, false);
      assert.deepEqual(old.blanked, [hidden.engram_id]);
      assert.equal(old.pushes.length, 1);
      assert.match(old.report.paused ?? "", /Worker/);
    } finally {
      r.close();
    }
  });

  it("blanks redacted and another's records at once, and only lists a person match", async () => {
    const r = rig();
    try {
      const hidden = r.add("Gets hidden");
      const gone = r.add("Gets redacted");
      const tagged = r.add("Call the contact list", { content: "An ordinary note." });
      const theirs = r.add("Theirs", { author_role: "other" });
      await r.sync();
      r.cloud.engrams[theirs.engram_id] = "from-an-older-build";
      r.engine.redact(hidden.engram_id);
      r.engine.redact(gone.engram_id);
      r.engine.index.mergeEngramTags(tagged.engram_id, ["contact"]);

      const { report, blanked } = await r.sync();
      assert.deepEqual(blanked.sort(), [hidden, gone, theirs].map((e) => e.engram_id).sort());
      assert.deepEqual(report.held_in_cloud, [{ id: tagged.engram_id, reason: "person" }]);
      assert.equal(r.cloud.engrams[tagged.engram_id]!.length, 64, "its cloud copy was touched");
    } finally {
      r.close();
    }
  });

  it("blanks a folio that rests on redacted words, and only lists one that rests on a person match", async () => {
    const r = rig();
    try {
      const a = r.add("First source", { content: "The first source says the cable is worn." });
      const b = r.add("Second source", { content: "The second source says the hook is fine." });
      for (const [slug, e] of [["rests-on-hidden", a], ["rests-on-tagged", b]] as const) {
        r.engine.createFolio({ slug, title: slug, intent: "research", sections: [{ id: "s", heading: "Findings", author_scope: "mixed", lines: [{ text: "A finding", citations: [e.engram_id] }] }] });
      }
      await r.sync();
      assert.deepEqual(Object.keys(r.cloud.folios).sort(), ["fol_rests-on-hidden", "fol_rests-on-tagged"]);
      r.engine.redact(a.engram_id);
      r.engine.index.mergeEngramTags(b.engram_id, ["people"]);
      const { report, pushes } = await r.sync();
      assert.deepEqual(pushes.flatMap((p) => p.folios ?? []), [{ project_slug: "fol_rests-on-hidden", title: "", status: "withdrawn", markdown: "", sha256: "withdrawn" }]);
      assert.ok(report.held_in_cloud.some((h) => h.id === "fol_rests-on-tagged" && h.reason === "person"));
    } finally {
      r.close();
    }
  });

  it("lists in a dry run what it would blank and remove, by ID and reason, and sends nothing", async () => {
    const r = rig();
    try {
      const hidden = r.add("zzleak gets redacted");
      await r.sync();
      r.engine.redact(hidden.engram_id);
      r.cloud.digests = { "tool-friction.md": "x", "sessions-index.json": "y" };
      r.cloud.outbox = [item(7, { author_role: "self" })];
      const { report } = await r.sync({ dryRun: true });
      assert.deepEqual(report.to_withdraw, [{ id: hidden.engram_id, reason: "redacted" }]);
      assert.deepEqual(report.digests_removed, ["tool-friction.md"]);
      assert.equal(report.withdrawn, 1);
      assert.deepEqual(r.calls.filter((c) => c.method !== "GET" || c.body), []);
      assert.ok(!JSON.stringify(report).includes("zzleak"));
    } finally {
      r.close();
    }
  });

  it("counts the digests a run would remove towards the ten", async () => {
    const r = rig();
    try {
      const notes = Array.from({ length: 8 }, (_, i) => r.add(`Note ${i}`));
      await r.sync();
      for (const note of notes) r.engine.redact(note.engram_id);
      r.cloud.digests = { "tool-friction.md": "x", "handoff-pack.md": "y", "workspace-index.md": "z" };
      const stopped = await r.sync();
      assert.equal(stopped.report.ok, false);
      assert.equal(stopped.pushes.length, 0);
      assert.match(stopped.report.paused ?? "", /8 cloud copies and remove 3 digests/);
      assert.equal((await r.sync({ allowWithdraw: true })).report.ok, true);
    } finally {
      r.close();
    }
  });

  it("stops before blanking more than ten at once, until told to", async () => {
    const r = rig();
    try {
      const notes = Array.from({ length: 11 }, (_, i) => r.add(`Note ${i}`));
      await r.sync();
      for (const note of notes) r.engine.redact(note.engram_id);
      r.add("New since");
      const stopped = await r.sync();
      assert.equal(stopped.report.ok, false);
      assert.match(stopped.report.paused ?? "", /--allow-withdraw/);
      assert.equal(stopped.pushes.length, 0);
      assert.equal(stopped.report.to_withdraw.length, 11);
      const allowed = await r.sync({ allowWithdraw: true });
      assert.equal(allowed.report.ok, true);
      assert.equal(allowed.blanked.length, 11);
    } finally {
      r.close();
    }
  });
});
