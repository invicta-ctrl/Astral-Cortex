import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine } from "../src/engine.js";
import { syncCortexCloud } from "../src/sync/cloud.js";
import { PRIVATE_STAYS, rule } from "../src/sync/outbound.js";

describe("Astral Cortex Bidirectional Cloud Sync", () => {
  it("pulls cloud outbox writes into local cryptographic ledger (hash-valid) and pushes kept engrams + digests cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-cloud-sync-"));
    const homeDir = join(dir, "cortex-home");
    const aiDir = join(dir, "ai-sessions");
    mkdirSync(join(aiDir, "digests"), { recursive: true });
    writeFileSync(join(aiDir, "digests", "project-activity.md"), "# Activity\n- astral: 5 turns\n", "utf8");

    const engine = new CortexEngine({ homeDir });
    try {
      // Seed 1 local kept engram
      engine.append({
        shelf: "kept",
        author_role: "self",
        source_platform: "claude",
        source_app: "claude-code",
        title: "Always-On Cloud Architecture",
        content: "Keep separate Workers for router and cortex with D1 sync.",
        project_slug: "astral",
        tags: ["architecture"],
      });

      // Simulated remote cloud Worker state
      let outbox = [
        {
          id: 7,
          op: "save_research",
          idempotency_key: "cloud:test:1",
          payload_json: JSON.stringify({
            author_role: "self",
            title: "Phone Decision",
            content: "Captured from phone while PC was asleep.",
            project_slug: "astral",
            tags: ["mobile"],
            shelf: "kept",
          }),
        },
      ];
      const acked: number[] = [];
      const pushedPayloads: any[] = [];

      const fakeFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = String(input);
        if (u.endsWith("/api/sync/outbox")) {
          return new Response(JSON.stringify({ items: outbox }), { status: 200 });
        }
        if (u.endsWith("/api/sync/outbox/ack")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as { ids: number[] };
          acked.push(...body.ids);
          outbox = outbox.filter((o) => !body.ids.includes(o.id));
          return new Response(JSON.stringify({ ok: true, acked: body.ids.length }), { status: 200 });
        }
        if (u.endsWith("/api/sync/state")) return Response.json({ sync_hash: "", rule: 1 });
        if (u.endsWith("/api/sync/manifest")) {
          return new Response(JSON.stringify({ engrams: {}, folios: {}, digests: {} }), { status: 200 });
        }
        if (u.endsWith("/api/sync/push")) {
          pushedPayloads.push(JSON.parse(String(init?.body ?? "{}")));
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      }) as typeof fetch;

      const report = await syncCortexCloud(engine, {
        baseUrl: "https://astral-cortex.example.test",
        token: "0123456789abcdef0123456789abcdef",
        aiSessionsDir: aiDir,
        fetchImpl: fakeFetch,
      });

      assert.equal(report.ok, true);
      assert.equal(report.pulled_from_cloud, 1);
      assert.deepEqual(acked, [7]);
      assert.equal(report.pushed.engrams, 2); // local kept + pulled cloud kept
      assert.equal(report.pushed.digests, 2); // built from the records, not read from the files on disk
      assert.ok(pushedPayloads.some((p) => p.digests?.length === 2));

      // Verify local cryptographic hash chains remain 100% valid after pulling cloud writes!
      const chains = engine.verifyChains();
      assert.equal(chains.every((c) => c.valid), true);

      // Verify pulled note is searchable locally
      const hits = engine.index.search({ query: "asleep" });
      assert.equal(hits.length, 1);
      assert.equal(hits[0]!.title, "Phone Decision");
    } finally {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sends which records belong together, private ones too, and stops cleanly at the Worker's daily limit", async () => {
    // The other answer to whether private records may go, kept working: PRIVATE_STAYS is one line.
    rule.privateStays = false;
    try {
      const dir = mkdtempSync(join(tmpdir(), "cortex-cloud-learned-"));
      const engine = new CortexEngine({ homeDir: join(dir, "home") });
      try {
        const add = (title: string, content: string, isPrivate = false) =>
          engine.append({ shelf: "kept", author_role: "self", source_platform: "claude", source_app: "claude-code", title, content, private: isPrivate });
        const one = add("Curing concrete slabs", "Concrete slabs need seven days of wet curing before formwork removal.");
        const two = add("Slab curing notes", "Wet curing of concrete slabs keeps formwork in place for seven days.");
        const hidden = add("Private slab curing", "Wet curing of concrete slabs, formwork, seven days, private.", true);
        add("Marmalade", "Oranges, sugar and patience.");

        const pushed: any[] = [];
        let limit = true;
        const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const u = String(input);
          if (u.endsWith("/outbox")) return Response.json({ items: [] });
          if (u.endsWith("/state")) return Response.json({ sync_hash: "", rule: 1 });
          if (u.endsWith("/manifest")) return Response.json({ engrams: {}, folios: {}, digests: {} });
          if (u.endsWith("/push")) {
            if (limit) return Response.json({ error: "DAILY_WRITE_LIMIT" }, { status: 429 });
            pushed.push(JSON.parse(String(init?.body)));
            return Response.json({ ok: true });
          }
          return new Response("Not found", { status: 404 });
        }) as typeof fetch;
        const sync = () => syncCortexCloud(engine, { baseUrl: "https://cortex.example.test", token: "t".repeat(32), aiSessionsDir: join(dir, "ai"), fetchImpl: fakeFetch });

        const stopped = await sync();
        assert.match(stopped.paused ?? "", /daily write limit/);
        assert.equal(stopped.pushed.engrams, 0);

        limit = false;
        const done = await sync();
        assert.equal(done.paused, undefined);
        assert.equal(done.pushed.engrams, 4);
        const last = pushed.at(-1);
        assert.ok(last.sync_hash);
        const related = JSON.parse(last.settings.related);
        assert.ok(related[one.engram_id].includes(two.engram_id));
        assert.ok(related[two.engram_id].includes(one.engram_id));
        assert.ok(Array.isArray(JSON.parse(last.settings.topics)));
        assert.ok(JSON.stringify(pushed).includes(hidden.engram_id), "private records sync");
      } finally {
        engine.close();
        rmSync(dir, { recursive: true, force: true });
      }
    } finally {
      rule.privateStays = PRIVATE_STAYS;
    }
  });
});
