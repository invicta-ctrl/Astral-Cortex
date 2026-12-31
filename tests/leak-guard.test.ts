// What may leave this machine. Every record here is made up; the server is fake and keeps every byte it is sent.
// Words with "zzleak" belong to records that must never leave, in any form.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine } from "../src/engine.js";
import { handleIpcRequest } from "../src/ipc/server.js";
import { syncCortexCloud } from "../src/sync/cloud.js";
import type { AppendEngramInput } from "../src/ledger/store.js";
import type { Engram } from "../src/types.js";

function rig() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-leak-"));
  const ai = join(dir, "ai");
  mkdirSync(join(ai, "digests"), { recursive: true });
  writeFileSync(join(ai, "digests", "handoff-pack.md"), "# Handoff pack\n", "utf8");
  writeFileSync(join(ai, "digests", "tool-friction.md"), "| zzleaktoolfile | 3 | 1 |\n", "utf8");
  writeFileSync(join(ai, "digests", "stray-notes.md"), "zzleakstray\n", "utf8");
  const engine = new CortexEngine({ homeDir: join(dir, "home") });

  const sent: string[] = [];
  const pushed: any[] = [];
  const held: Record<string, string> = {};
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    sent.push(`${init?.method ?? "GET"} ${url} ${String(init?.body ?? "")}`);
    if (url.endsWith("/outbox")) return Response.json({ items: [] });
    if (url.endsWith("/state")) return Response.json({ sync_hash: "", rule: 1 });
    if (url.endsWith("/manifest")) return Response.json({ engrams: held, folios: {}, digests: {} });
    const body = JSON.parse(String(init?.body));
    pushed.push(body);
    for (const e of body.engrams ?? []) held[e.engram_id] = e.sha256;
    return Response.json({ ok: true });
  }) as typeof fetch;

  const add = (title: string, more: Partial<AppendEngramInput> = {}) =>
    engine.append({ shelf: "kept", author_role: "self", source_platform: "claude", source_app: "claude-code", title, content: `${title}.`, ...more });

  return {
    engine, sent, pushed, held, add,
    /** A sync against a server that holds nothing, unless `keep` is set. Returns what was sent. */
    async sync(keep = false, dryRun = false) {
      if (!keep) for (const id of Object.keys(held)) delete held[id];
      sent.length = 0;
      pushed.length = 0;
      const report = await syncCortexCloud(engine, { baseUrl: "https://cortex.example.test", token: "t".repeat(32), aiSessionsDir: ai, fetchImpl, dryRun });
      return { report, bytes: sent.join("\n"), engrams: pushed.flatMap((p) => p.engrams ?? []) as any[] };
    },
    /** Writes a record the normal path cannot make, the way a damaged or foreign ledger line would look. */
    forge(from: Engram, change: Record<string, unknown>) {
      appendFileSync(engine.ledger.partitionPath("self"), JSON.stringify({ ...from, ...change }) + "\n", "utf8");
    },
    close() {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function approveOtherNote(engine: CortexEngine, title: string, content: string): string {
  const staged = handleIpcRequest(engine, {
    jsonrpc: "2.0", id: 1, method: "stage_proposal",
    params: { action: "append_engram", payload: { title, content, author_role: "other", tags: ["zzleaktag"], project_slug: "zzleakproject" } },
  });
  const id = (staged.result as any).proposal.proposal_id;
  const done = handleIpcRequest(engine, { jsonrpc: "2.0", id: 2, method: "proposal_approve", params: { proposal_id: id } });
  return (done.result as any).applied.engram_id;
}

function seedAllowed(r: ReturnType<typeof rig>): Engram[] {
  return [
    r.add("Curing concrete slabs", { content: "Concrete slabs need seven days of wet curing before formwork removal.", project_slug: "site" }),
    r.add("Slab curing notes", { author_role: "ai", content: "Wet curing of concrete slabs keeps formwork in place for seven days.", project_slug: "site" }),
    r.add("Formwork removal", { content: "Remove formwork after wet curing of the concrete slabs for seven days." }),
    r.add("A saved question", { shelf: "saved", source_conversation_id: "talk-1", content: "How long should a slab cure?" }),
    r.add("A saved answer", { shelf: "saved", author_role: "ai", source_conversation_id: "talk-1", content: "Seven days, kept wet." }),
  ];
}

/** Every kind of record that must stay, each linked to and from an allowed one. Returns their IDs. */
function seedRefused(r: ReturnType<typeof rig>, friend: Engram): string[] {
  const words = "zzleak concrete slabs wet curing formwork seven days";
  const link = { synapses: [{ target_id: friend.engram_id, relation: "provenance" as const, weight: 1 }] };
  const leaky = (n: string, more: Partial<AppendEngramInput>) =>
    r.add(`zzleak ${n}`, { content: `${words} ${n}`, source_app: "zzleakapp", source_conversation_id: `zzleak-talk-${n}`, project_slug: "zzleakproject", ...link, ...more });
  const records = [
    leaky("other kept", { author_role: "other" }),
    leaky("other saved", { author_role: "other", shelf: "saved", content: "[Tool: zzleaktool] error zzleak" }),
    leaky("person tag", { tags: ["Person:zzleakname"] }),
    leaky("people folder", { project_slug: "people" }),
    leaky("people front matter", { content: `---\ntype: person\n---\n${words}` }),
  ];
  const gone = leaky("redacted", {});
  r.engine.redact(gone.engram_id);
  const ids = [...records, gone].map((e) => e.engram_id);
  const base = records[0]!;
  for (const [n, change] of [["robot", { author_role: "robot" }], ["null", { author_role: null }], ["cased", { author_role: "Self" }]] as const) {
    const id = `eng_zzleak${n}`;
    r.forge(base, { ...change, engram_id: id, title: `zzleak ${n}`, content: `${words} ${n}` });
    ids.push(id);
  }
  ids.push(approveOtherNote(r.engine, "zzleak approved note", `${words} approved`));
  for (const id of ids) {
    r.engine.index.upsertSynapse(friend.engram_id, id, "inferred", 0.9);
    r.engine.index.noteUsedTogether(friend.engram_id, id);
    r.engine.index.noteUsedTogether(friend.engram_id, id);
  }
  return ids;
}

describe("Cloud leak guard", () => {
  it("lets an approved note by someone else stay on the kept shelf here, and sends 0 bytes of it", async () => {
    const r = rig();
    try {
      seedAllowed(r);
      const id = approveOtherNote(r.engine, "zzleak approved note", "zzleak words another person wrote");
      assert.equal(r.engine.ledger.getById(id)!.shelf, "kept");
      assert.equal(r.engine.index.search({ query: "zzleak" }).length, 1);
      const { bytes } = await r.sync();
      assert.ok(!bytes.includes(id), "its ID left");
      assert.ok(!/zzleak(?!toolfile|stray)/i.test(bytes), "its words left");
    } finally {
      r.close();
    }
  });

  it("sends exactly the same bytes whether or not refused records exist: no body, link, tag, count or digest of them", async () => {
    const r = rig();
    try {
      const [friend] = seedAllowed(r);
      const before = await r.sync();
      const ids = seedRefused(r, friend!);
      const after = await r.sync();
      assert.ok(!/zzleak/i.test(after.bytes), "a refused word left");
      for (const id of ids) assert.ok(!after.bytes.includes(id), "a refused ID left");
      assert.equal(after.bytes, before.bytes);
    } finally {
      r.close();
    }
  });

  it("still syncs the owner's own and AI records, with their links and digests, and counts what it refused", async () => {
    const r = rig();
    try {
      const allowed = seedAllowed(r);
      seedRefused(r, allowed[0]!);
      const { report, engrams, bytes } = await r.sync();
      assert.deepEqual(engrams.map((e) => e.engram_id).sort(), allowed.map((e) => e.engram_id).sort());
      assert.deepEqual(Object.keys(engrams[0]).sort(), ["author_role", "content", "created_at", "engram_id", "private", "project_slug", "redacted", "sha256", "shelf", "source_app", "source_platform", "tags", "title"]);
      const related = JSON.parse(r.pushed.at(-1).settings.related);
      assert.ok(related[allowed[0]!.engram_id].includes(allowed[1]!.engram_id));
      assert.deepEqual(r.pushed.at(-1).digests.map((d: any) => d.name).sort(), ["project-activity.md", "sessions-index.json"]);
      assert.match(bytes, /talk-1/);
      assert.ok(report.refused.author >= 6);
      assert.equal(report.refused.unsure, 0);
      assert.equal(report.refused.redacted, 1);
      assert.equal(report.refused.person, 3);
      assert.equal(report.refused.digests, 3);
      assert.ok(!/zzleak/.test(JSON.stringify(report)));
    } finally {
      r.close();
    }
  });

  it("sends a folio only when every record it cites may leave", async () => {
    const r = rig();
    try {
      const [mine] = seedAllowed(r);
      const theirs = r.add("zzleak cited words", { author_role: "other" });
      const line = (text: string, id: string) => ({ id: "s", heading: "Findings", author_scope: "mixed" as const, lines: [{ text, citations: [id] }] });
      r.engine.createFolio({ slug: "clean", title: "Clean folio", intent: "research", sections: [line("Slabs cure wet", mine!.engram_id)] });
      r.engine.createFolio({ slug: "tainted", title: "zzleak folio", intent: "research", sections: [line("zzleak quoted", theirs.engram_id)] });
      const { report } = await r.sync();
      assert.deepEqual(r.pushed.at(-1).folios.map((f: any) => f.project_slug), ["fol_clean"]);
      assert.equal(report.refused.folios, 1);
      assert.ok(!r.sent.join("\n").includes(theirs.engram_id));
    } finally {
      r.close();
    }
  });

  it("blanks a record redacted after it was sent, sending only its ID, once, and only lists one marked a person", async () => {
    const r = rig();
    try {
      const hide = r.add("zzleak later private", { content: "zzleak private words" });
      const tag = r.add("zzleak later a person", { content: "zzleak person words" });
      r.add("Stays", {});
      await r.sync();
      assert.ok(r.held[hide.engram_id]);

      r.engine.redact(hide.engram_id);
      r.engine.index.mergeEngramTags(tag.engram_id, ["people"]);

      const dry = await r.sync(true, true);
      assert.equal(dry.report.withdrawn, 1);
      assert.equal(dry.engrams.length, 0);

      const { report, engrams, bytes } = await r.sync(true);
      assert.ok(!/zzleak/.test(bytes), "their words left again");
      assert.equal(report.withdrawn, 1);
      assert.deepEqual(engrams.map((e) => [e.engram_id, e.title, e.content, e.tags, e.redacted]), [[hide.engram_id, "", "", [], true]]);
      assert.deepEqual(report.held_in_cloud, [{ id: tag.engram_id, reason: "person" }]);

      const again = await r.sync(true);
      assert.equal(again.report.withdrawn, 0);
      assert.ok(!again.bytes.includes(hide.engram_id));
    } finally {
      r.close();
    }
  });

  it("keeps a mixed batch larger than one push apart", async () => {
    const r = rig();
    try {
      for (let i = 0; i < 30; i++) r.add(`Own note ${i}`);
      for (let i = 0; i < 10; i++) r.add(`zzleak note ${i}`, { author_role: "other" });
      const { engrams, bytes } = await r.sync();
      assert.equal(engrams.length, 30);
      assert.ok(!/zzleak(?!toolfile|stray)/.test(bytes));
    } finally {
      r.close();
    }
  });
});

// The index of the heavy files: a card says where a file is and what it is. The card goes up, the file never does.
const card = (name: string, more: Record<string, unknown> = {}) =>
  JSON.stringify({ artifact_type: "image", location: `ai-sessions/artifacts/site/${name}`, sha256: "a".repeat(64), summary: `${name} (800x600)`, ...more });
const asCard = (content: string, more: Partial<AppendEngramInput> = {}): Partial<AppendEngramInput> =>
  ({ author_role: "other", shelf: "saved", source_platform: "local", source_app: "astral-artifact", tags: ["layer:artifact", "artifact:image"], content, ...more });

describe("Artifact cards", () => {
  it("sends the card of a heavy file, and no other record by someone else", async () => {
    const r = rig();
    try {
      const sent = r.add("[Artifact:image] plan.png", asCard(card("plan.png", { meta: { bytes: 5_000_000 } })));
      r.add("zzleak no tag", asCard(card("zzleak.png"), { tags: ["artifact:image"] }));
      r.add("zzleak not a card", asCard("zzleak words another person wrote"));
      r.add("zzleak more than a card", asCard(card("zzleak2.png", { bytes_of_the_file: "zzleak" })));
      const { engrams, bytes } = await r.sync();
      assert.deepEqual(engrams.map((e) => e.engram_id), [sent.engram_id]);
      assert.equal(engrams[0].content, sent.content);
      assert.ok(!/zzleak(?!toolfile|stray)/i.test(bytes));
    } finally {
      r.close();
    }
  });

  it("takes keys out of a card's title, tags, summary and path, and leaves it a card", async () => {
    const r = rig();
    try {
      // Made up, and built from pieces so that no file holds one.
      const key = `${"gh" + "p_"}a1B2c3D4e5F6g7H8j9K0a1B2c3D4e5F6g7H8`;
      r.add(`[Artifact:doc] ${key}`, asCard(card(`${key}.md`, { summary: `notes ${key}`, meta: { headings: [`use ${key}`] } }), { tags: ["layer:artifact", `name:${key}`] }));
      const { engrams, bytes } = await r.sync();
      assert.equal(engrams.length, 1);
      assert.ok(!bytes.toLowerCase().includes(key.slice(4, 20).toLowerCase()), "a key left");
      assert.equal(JSON.parse(engrams[0].content).artifact_type, "image");
    } finally {
      r.close();
    }
  });

  it("sends every card whole, not only among the newest saved records, and blanks a redacted one", async () => {
    const r = rig();
    try {
      const old = r.add("[Artifact:image] old.png", asCard(card("old.png", { summary: "s".repeat(700) }), { created_at: "2020-01-01T00:00:00.000Z" }));
      for (let i = 0; i < 301; i++) r.add(`saved ${i}`, { shelf: "saved" });
      const first = await r.sync();
      assert.equal(first.engrams.find((e) => e.engram_id === old.engram_id)?.content, old.content);
      assert.ok(old.content!.length > 800);
      r.engine.redact(old.engram_id);
      const second = await r.sync(true);
      assert.deepEqual(second.engrams.find((e) => e.engram_id === old.engram_id)?.redacted, true);
    } finally {
      r.close();
    }
  });
});

describe("Heavy files stay", () => {
  it("sends no text of an artifact file or of a record over 64 KB, by the ordinary path", async () => {
    const r = rig();
    try {
      const light = r.add("a long note", { content: `light ${"words ".repeat(10_900)}`.slice(0, 65_536) });
      r.add("zzleak artifact", { author_role: "ai", shelf: "saved", tags: ["layer:artifact"], content: "[Artifact: walkthrough.md]\nzzleak steps" });
      r.add("zzleak kept artifact", { tags: ["layer:artifact"], content: "zzleak plan" });
      r.add("zzleak heavy kept", { content: `zzleak ${"words ".repeat(11_000)}` });
      r.add("zzleak heavy saved", { shelf: "saved", content: `zzleak ${"ñ".repeat(33_000)}` });
      const { report, engrams, bytes } = await r.sync();
      assert.deepEqual(engrams.map((e) => e.engram_id), [light.engram_id]);
      assert.ok(!/zzleak(?!toolfile|stray)/i.test(bytes), "text of a heavy file left");
      assert.equal(report.refused.heavy, 4);
    } finally {
      r.close();
    }
  });
});
