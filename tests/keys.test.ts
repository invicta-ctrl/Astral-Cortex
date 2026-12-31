// Private records of the owner and of AI sync; keys never do, and are not saved. Every record and key is made up.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine } from "../src/engine.js";
import { syncCortexCloud } from "../src/sync/cloud.js";
import type { AppendEngramInput } from "../src/ledger/store.js";
import { PRIVATE_STAYS, rule } from "../src/sync/outbound.js";

const KEY = `${"gh" + "p_"}a1B2c3D4e5F6g7H8j9K0a1B2c3D4e5F6g7H8`;
const UNSURE = "password: Tr0ub4dor!";

function rig() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-keys-"));
  const engine = new CortexEngine({ homeDir: join(dir, "home") });
  const sent: string[] = [];
  const pushed: any[] = [];
  const cloud = { engrams: {} as Record<string, string>, outbox: [] as any[] };
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const what = String(input).split("/api/sync/")[1]!;
    sent.push(String(init?.body ?? ""));
    if (what === "outbox") return Response.json({ items: cloud.outbox.splice(0) });
    if (what === "state") return Response.json({ sync_hash: "", rule: 1 });
    if (what === "manifest") return Response.json({ engrams: cloud.engrams, folios: {}, digests: {} });
    if (what === "push") pushed.push(JSON.parse(String(init?.body)));
    return Response.json({ ok: true });
  }) as typeof fetch;
  const add = (title: string, more: Partial<AppendEngramInput> = {}) =>
    engine.append({ shelf: "kept", author_role: "self", source_platform: "claude", source_app: "claude-code", title, content: `${title}.`, ...more });
  /** Writes a record as an older build saved it, key and all. */
  const older = (from: string, content: string) => {
    const file = engine.ledger.partitionPath("self");
    const lines = readFileSync(file, "utf8").trimEnd().split("\n");
    const i = lines.findIndex((l) => l.includes(`"engram_id":"${from}"`));
    lines[i] = JSON.stringify({ ...JSON.parse(lines[i]!), content });
    return import("node:fs").then((fs) => fs.writeFileSync(file, lines.join("\n") + "\n", "utf8"));
  };
  return {
    dir, engine, sent, pushed, cloud, add, older,
    async sync() {
      sent.length = 0;
      pushed.length = 0;
      const report = await syncCortexCloud(engine, { baseUrl: "https://cortex.example.test", token: "t".repeat(32), aiSessionsDir: join(dir, "ai"), fetchImpl });
      return { report, bytes: sent.join("\n"), engrams: pushed.flatMap((p) => p.engrams ?? []) as any[] };
    },
    ledger: () => ["self", "ai", "other"].map((role) => { try { return readFileSync(engine.ledger.partitionPath(role as "self"), "utf8"); } catch { return ""; } }).join(""),
    close() {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("Private records sync, keys never do", () => {
  it("keeps no key in anything it saves: records, tags, proposals, folios and notes pulled from the cloud", async () => {
    const r = rig();
    try {
      const note = r.add("Deploy notes", { content: `Use ${KEY} on Friday.`, tags: [`token:${KEY}`], project_slug: "site" });
      assert.ok(note.content!.startsWith("Use [key removed: github-token] on Friday."));
      r.engine.createFolio({ slug: "keys", title: `Folio ${KEY}`, intent: "research", sections: [{ id: "s", heading: "Findings", author_scope: "mixed", lines: [{ text: `with ${KEY}`, citations: [note.engram_id] }] }] });
      r.engine.policy.proposeEngram({ client_id: "c", tier: "write" }, { title: "p", content: `key ${KEY}`, author_role: "ai" });
      r.cloud.outbox = [{ id: 1, op: "save_engram", idempotency_key: "cloud:1", payload_json: JSON.stringify({ title: "Pulled", content: `from the phone ${KEY}`, author_role: "self" }) }];
      await r.sync();
      assert.ok(!r.ledger().includes(KEY), "in the ledger");
      assert.ok(!JSON.stringify([r.engine.index.listProposals("pending"), r.engine.index.listFolios(), r.engine.index.search({ query: "Friday" })]).includes(KEY), "in the index");
    } finally {
      r.close();
    }
  });

  it("sends the owner's and AI private records, however they are marked", async () => {
    // The other answer to whether private records may go, kept working: PRIVATE_STAYS is one line.
    rule.privateStays = false;
    try {
      const r = rig();
      try {
        const marked = [
          r.add("Column", { private: true }), r.add("Front", { content: "---\nprivate: true\n---\nslab" }), r.add("Tag", { tags: ["confidential"] }),
          r.add("Hash", { author_role: "ai", content: "slab #private" }), r.add("Folder", { project_slug: "private-notes" }),
        ];
        const { engrams, report } = await r.sync();
        assert.deepEqual(engrams.map((e) => e.engram_id).sort(), marked.map((e) => e.engram_id).sort());
        assert.equal(report.to_withdraw.length, 0);
      } finally {
        r.close();
      }
    } finally {
      rule.privateStays = PRIVATE_STAYS;
    }
  });

  it("sends an older record with its key taken out, and keeps back and lists one it is unsure of", async () => {
    const r = rig();
    try {
      const old = r.add("Old note", { content: "placeholder one" });
      const doubt = r.add("Doubtful", { content: "placeholder two" });
      await r.older(old.engram_id, `token ${KEY} used on the old PC`);
      await r.older(doubt.engram_id, UNSURE);
      const { engrams, bytes, report } = await r.sync();
      assert.ok(!bytes.includes(KEY.slice(0, 12)));
      assert.ok(!bytes.includes("Tr0ub4dor"));
      assert.deepEqual(engrams.map((e) => e.content), ["token [key removed: github-token] used on the old PC"]);
      assert.deepEqual(report.unsure_keys, [doubt.engram_id]);
      assert.equal(report.refused.unsure, 1);
      assert.ok(r.ledger().includes(KEY), "a record already saved is left as it was");
    } finally {
      r.close();
    }
  });
});
