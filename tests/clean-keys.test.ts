// Cleaning records that were saved with a key in them. Made-up records in a throwaway folder.
import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CortexEngine } from "../src/engine.js";
import { cleanKeys } from "../src/clean-keys.js";

const KEY = `${"gh" + "p_"}a1B2c3D4e5F6g7H8j9K0a1B2c3D4e5F6g7H8`;

it("counts first, then puts a cleaned copy in each record's place, keeping the chain whole", () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-clean-"));
  const engine = new CortexEngine({ homeDir: join(dir, "home") });
  try {
    const plain = engine.append({ author_role: "self", shelf: "saved", source_platform: "claude", title: "plain", content: "Nothing to hide here." });
    const held = engine.append({ author_role: "self", shelf: "saved", source_platform: "claude", title: "old", content: "placeholder", project_slug: "site", tags: ["layer:ai-session"] });
    // As an older build saved it: the key in the text, the chain sealed over that text.
    const file = engine.ledger.partitionPath("self");
    const lines = readFileSync(file, "utf8").trimEnd().split("\n");
    const old = JSON.parse(lines[1]!);
    old.content = `token ${KEY} for the deploy [REDACTED:GITHUB_TOKEN:${"gh" + "p_"}a1]`;
    lines[1] = JSON.stringify(old);
    writeFileSync(file, lines.join("\n") + "\n", "utf8");

    assert.deepEqual(cleanKeys(engine, false), { records: 2, with_keys: 1, in_titles_or_tags: 0, may_hold: 0, cleaned: 0, index_wiped: null, ids: [held.engram_id] });
    assert.equal(engine.ledger.readAll().length, 2);
    assert.deepEqual(cleanKeys(engine, true), { records: 2, with_keys: 1, in_titles_or_tags: 0, may_hold: 0, cleaned: 1, index_wiped: true, ids: [held.engram_id] });
    const after = engine.ledger.readAll();
    const copy = after.find((e) => e.version_of === held.engram_id)!;
    assert.equal(copy.content, "token [key removed: github-token] for the deploy [key removed: github-token]");
    assert.deepEqual([copy.created_at, copy.shelf, copy.project_slug, copy.tags], [held.created_at, "saved", "site", ["layer:ai-session"]]);
    assert.equal(after.find((e) => e.engram_id === held.engram_id)!.redacted, true);
    assert.ok(!readFileSync(file, "utf8").includes(KEY.slice(0, 12)));
    assert.equal(after.find((e) => e.engram_id === plain.engram_id)!.redacted, false);
    assert.ok(engine.verifyChains().every((c) => c.valid), "the chain is whole");
    assert.deepEqual(cleanKeys(engine, true), { records: 3, with_keys: 0, in_titles_or_tags: 0, may_hold: 0, cleaned: 0, index_wiped: null, ids: [] });
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("takes keys out of titles, tags and the folder too, and the chain still verifies", () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-clean-"));
  const engine = new CortexEngine({ homeDir: join(dir, "home") });
  try {
    // As an older build saved them: the ledger's own append cleans nothing, so the chain is sealed over the key.
    const old = (title: string, content: string) => {
      const saved = engine.ledger.append({ author_role: "self", shelf: "saved", source_platform: "claude", source_app: "claude-code", title, content, tags: [`note:${KEY}`], project_slug: `p-${KEY}` });
      engine.index.indexEngram(saved);
      return saved;
    };
    const live = old(`deploy with ${KEY}`, "Nothing in the text.");
    const gone = old(`old ${KEY}`, "Already redacted.");
    engine.redact(gone.engram_id);
    engine.ledger.append({ author_role: "self", source_platform: "claude", title: "after", content: "A later record." });

    const count = cleanKeys(engine, false);
    assert.deepEqual([count.with_keys, count.in_titles_or_tags], [1, 1 + Number(engine.ledger.getById(gone.engram_id)!.title.includes(KEY))]);
    cleanKeys(engine, true);

    const file = readFileSync(engine.ledger.partitionPath("self"), "utf8");
    assert.ok(!file.toLowerCase().includes(KEY.slice(4, 20).toLowerCase()), "a key stayed in the ledger");
    assert.ok(engine.verifyChains().every((c) => c.valid), "the chain is whole");
    const copy = engine.ledger.readAll().find((e) => e.version_of === live.engram_id)!;
    assert.deepEqual([copy.title, copy.tags, copy.project_slug], ["deploy with [key removed: github-token]", ["note:[key removed: github-token]"], "p-[key removed: github-token]"]);
    const db = new DatabaseSync(engine.config.dbPath, { readOnly: true });
    const heads = JSON.stringify(db.prepare("SELECT title, tags_json, project_slug FROM engrams").all());
    db.close();
    assert.ok(!heads.toLowerCase().includes(KEY.slice(4, 20).toLowerCase()), "a key stayed in the index");
    assert.deepEqual([cleanKeys(engine, true).with_keys, cleanKeys(engine, false).in_titles_or_tags], [0, 0]);

    // A cleaned header is still sealed: changing it is noticed.
    writeFileSync(engine.ledger.partitionPath("self"), file.replace("deploy with [key", "deploy without [key"), "utf8");
    assert.equal(engine.verifyChains().find((c) => c.author_role === "self")!.valid, false);
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
