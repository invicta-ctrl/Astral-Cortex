// Main's new ways of writing, each given made-up keys: none may reach any file. Keys are built from pieces.
import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import AdmZip from "adm-zip";
import { CortexEngine } from "../src/engine.js";
import { applySyncBatch } from "../src/workers/tier5-sync.js";

// One whose shape is in its capitals, so that lowercasing it first would hide it, and one in small letters.
const UPPER = `${"AK" + "IA"}Q7W2M5N4P6R8S9T0`;
const LOWER = `${"gh" + "p_"}a1b2c3d4e5f6g7h8j9k0a1b2c3d4e5f6g7h8`;
const CORES = [UPPER.slice(4).toLowerCase(), LOWER.slice(4, 24)];

function home() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-writes-"));
  const engine = new CortexEngine({ homeDir: join(dir, "home"), vaultDir: join(dir, "vault") });
  /** Every file under the made-up folder that holds part of a key. */
  const holding = (at = dir): string[] =>
    readdirSync(at).flatMap((name) => {
      const path = join(at, name);
      if (statSync(path).isDirectory()) return holding(path);
      const text = readFileSync(path, "latin1").toLowerCase();
      return CORES.some((core) => text.includes(core)) || CORES.some((core) => path.toLowerCase().includes(core)) ? [path.slice(dir.length + 1)] : [];
    });
  return {
    dir, engine, holding,
    close() {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

it("registers an artifact card, and updates it in place, with no key anywhere", () => {
  const r = home();
  try {
    const card = (summary: string) => ({
      project_slug: `site ${UPPER}`, artifact_type: "doc" as const, location: `ai-sessions/artifacts/${LOWER}.md`,
      summary, meta: { headings: [`use ${UPPER}`], [LOWER]: 1 }, source_app: `tool-${UPPER}`, sha256: LOWER,
    });
    r.engine.registerArtifact(card(`first ${UPPER}`));
    r.engine.registerArtifact({ ...card(`second ${UPPER} ${LOWER}`), sha256: undefined });
    r.engine.registerArtifact({ ...card(`third ${UPPER}`), sha256: undefined });
    assert.deepEqual(r.holding(), []);
  } finally {
    r.close();
  }
});

it("ingests a session with keys in its names, tags and folder, and stages research, with no key anywhere", () => {
  const r = home();
  try {
    r.engine.ingestSession({
      session_id: `talk-${UPPER}`, source_app: `agent ${UPPER}`, project_slug: `p ${UPPER}`,
      turns: [{ turn_index: 1, author_role: "self", content: `the key is ${LOWER} for the deploy`, tags: [`note:${UPPER}`, `x:${LOWER}`] }],
    } as Parameters<CortexEngine["ingestSession"]>[0]);
    assert.deepEqual(r.holding(), []);
  } finally {
    r.close();
  }
});

it("imports an export with keys in its title, ids and text, with no key anywhere but the export itself", async () => {
  const r = home();
  const inbox = mkdtempSync(join(tmpdir(), "cortex-export-"));
  try {
    const zip = new AdmZip();
    zip.addFile("conversations.json", Buffer.from(JSON.stringify([{
      uuid: `conv-${UPPER}`, name: `Deploy ${UPPER}`,
      chat_messages: [{ uuid: `msg-${UPPER}`, sender: "human", text: `token ${LOWER} for it`, created_at: "2026-12-01T00:00:00Z" }],
    }]), "utf8"));
    const path = join(inbox, "export.zip");
    writeFileSync(path, zip.toBuffer());
    const report = await r.engine.ingest(path, "claude", `site ${UPPER}`);
    assert.ok(report && r.engine.ledger.readAll().length > 0, "nothing was imported");
    assert.deepEqual(r.holding(), []);
  } finally {
    rmSync(inbox, { recursive: true, force: true });
    r.close();
  }
});

it("applies a sync batch of tags, a lesson and feedback with no key anywhere", () => {
  const r = home();
  try {
    const note = r.engine.append({ author_role: "self", source_platform: "claude", title: "note", content: "made up" });
    applySyncBatch(r.engine, "client", {
      tags: [{ engram_id: note.engram_id, tags: [`Key:${UPPER}`, `k:${LOWER}`] }],
      ai_lessons: [{ title: `Lesson ${UPPER}`, content: `use ${LOWER}`, category: "playbooks", slug: `l ${UPPER}`, project_slug: null }],
    } as Parameters<typeof applySyncBatch>[2]);
    r.engine.index.recordLearningFeedback({ engram_id: note.engram_id, action: "pin", reason: `because ${UPPER}`, scope: `tagger ${LOWER}` });
    assert.deepEqual(r.holding(), []);
  } finally {
    r.close();
  }
});
