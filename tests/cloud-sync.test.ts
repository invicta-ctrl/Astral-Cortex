import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine } from "../src/engine.js";
import { syncCortexCloud } from "../src/sync/cloud.js";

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
      assert.equal(report.pushed.digests, 1);
      assert.ok(pushedPayloads.some((p) => p.digests?.length === 1));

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
});
