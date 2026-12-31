// The owner lists and ends access grants from the PC. The server here is fake.
import { it } from "node:test";
import assert from "node:assert/strict";
import { cloudGrants } from "../src/sync/cloud.js";

it("lists the grants, ends one by ID or all of them, and never ends any without being told which", async () => {
  const calls: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${String(input)} ${String(init?.body ?? "")}`.trim());
    return Response.json(init?.method === "POST" ? { ok: true, revoked: 1 } : { grants: [{ id: "g1", name: "Phone" }] });
  }) as typeof fetch;
  const cloud = { baseUrl: "https://cortex.example.test", token: "t".repeat(32), fetchImpl };
  assert.deepEqual(await cloudGrants([], cloud), { grants: [{ id: "g1", name: "Phone" }] });
  assert.deepEqual(await cloudGrants(["revoke", "g1"], cloud), { ok: true, revoked: 1 });
  await cloudGrants(["revoke", "--all"], cloud);
  assert.deepEqual(calls, ["GET https://cortex.example.test/api/grants", 'POST https://cortex.example.test/api/grants/revoke {"id":"g1"}', 'POST https://cortex.example.test/api/grants/revoke {"all":true}']);
  for (const args of [["revoke"], ["revoke", "--al"], ["remove", "g1"]]) await assert.rejects(cloudGrants(args, cloud), /Usage/);
  assert.equal(calls.length, 3);
});
