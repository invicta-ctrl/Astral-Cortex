// The audit of the joined branch. Made-up records in throwaway folders; "keys" are built from pieces.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { exportArchive, restoreArchive } from "../src/archive.js";
import { resolveCortexConfig } from "../src/config.js";
import { CortexEngine } from "../src/engine.js";
import { catchUp, rebuildCurrentIndex } from "../src/home.js";
import { PartitionedLedger } from "../src/ledger/store.js";
import { removeSecrets } from "../src/secrets.js";

const KEY = `${"gh" + "p_"}a1B2c3D4e5F6g7H8j9K0a1B2c3D4e5F6g7H8`;
const CORE = KEY.slice(4, 24).toLowerCase();

describe("the content scan in CI", () => {
  const workflow = readFileSync(fileURLToPath(new URL("../../.github/workflows/ci.yml", import.meta.url)), "utf8");
  const pattern = /git grep -n -E '([^']+)'/.exec(workflow)?.[1] ?? "";

  it("uses a pattern git can read, finds a planted hit, and nothing in clean files", () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-scan-"));
    try {
      const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "pipe" });
      const scan = () => spawnSync("git", ["-C", dir, "grep", "-n", "-E", pattern, "--", ":!.github/workflows/ci.yml", ":!tests/*"], { encoding: "utf8" });
      git("init", "-q");
      writeFileSync(join(dir, "clean.txt"), "nothing to see\n");
      git("add", "-A");
      assert.equal(scan().status, 1, scan().stderr);
      for (const planted of [`token ${KEY}`, `path C:${"\\"}Users${"\\"}somebody${"\\"}file`, `-----BEGIN ${"PRIVATE"} KEY-----`]) {
        writeFileSync(join(dir, "planted.txt"), `${planted}\n`);
        git("add", "-A");
        assert.equal(scan().status, 0, planted.slice(0, 12));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not hide a scan that failed", () => {
    const step = workflow.slice(workflow.indexOf("Tracked-file secret"), workflow.indexOf("Lint GitHub Actions"));
    assert.ok(step && !step.includes("|| true"), "an error of the scan is swallowed");
  });
});

it("holds back a short plain word alone on the line under 'password'", () => {
  for (const text of ["password\nsunshine\n", "Password\n  abc12", "the admin password\nletmein\nand then sign in"]) {
    const out = removeSecrets(text);
    assert.deepEqual([out.text, out.removed], [text, []]);
    assert.ok(out.unsure.length, text);
  }
  for (const text of ["password\nreset", "## Password\n\nSet one on the next screen.", "the password\nwas changed"]) assert.deepEqual(removeSecrets(text).unsure, [], text);
});

/** Runs with a home of its own, and gives the settings back afterwards. */
function sandbox(body: (root: string, use: (name: string) => string) => void) {
  const root = mkdtempSync(join(tmpdir(), "cortex-shown-"));
  const names = ["LOCALAPPDATA", "ASTRAL_CORTEX_HOME", "ASTRAL_CORTEX_DB", "ASTRAL_CORTEX_VAULT", "ASTRAL_CORTEX_KEY_REF"];
  const before = names.map((n) => process.env[n]);
  for (const n of names) delete process.env[n];
  process.env.LOCALAPPDATA = join(root, "local");
  try {
    body(root, (name) => (process.env.ASTRAL_CORTEX_HOME = join(root, name)));
  } finally {
    names.forEach((n, i) => (before[i] === undefined ? delete process.env[n] : (process.env[n] = before[i])));
    rmSync(root, { recursive: true, force: true });
  }
}

/** A record as an older build left it: the key sealed into the ledger. */
function leftBehind(home: string) {
  mkdirSync(join(home, "ledger"), { recursive: true });
  return new PartitionedLedger(join(home, "ledger")).append({
    author_role: "self", source_platform: "claude", source_app: "claude-code", title: `deploy ${KEY}`,
    content: `run it with ${KEY}`, tags: [`note:${KEY}`], project_slug: `p-${KEY}`,
  });
}

/** Everything the index of the home in use shows or searches. */
function indexed(): string {
  const db = new DatabaseSync(resolveCortexConfig().dbPath, { readOnly: true });
  const all = ["engrams", "engrams_fts", "fts_human", "fts_ai"].map((t) => JSON.stringify(db.prepare(`SELECT * FROM ${t}`).all())).join();
  db.close();
  return all.toLowerCase();
}

const shown = (id: string) => {
  const engine = new CortexEngine({});
  try {
    return [JSON.stringify(engine.index.getPublicEngram(id)), engine.index.search({ query: "deploy" }).length] as const;
  } finally {
    engine.close();
  }
};

it("indexes and shows a carried record without its key", () => {
  sandbox((root, use) => {
    leftBehind(join(root, "old"));
    use("current");
    assert.equal(catchUp(join(root, "old")).carried, 1);
    assert.ok(indexed().includes("deploy") && !indexed().includes(CORE), "the key is in the index");
  });
});

it("indexes and shows a rebuilt or restored record without its key, and leaves the ledger byte for byte", () => {
  sandbox((root, use) => {
    const home = use("first");
    const record = leftBehind(home);
    const ledger = () => readFileSync(join(process.env.ASTRAL_CORTEX_HOME!, "ledger", "engrams_self.ndjson"));
    const bytes = ledger();
    rebuildCurrentIndex();
    assert.ok(!indexed().includes(CORE), "rebuilt with the key");
    const [seen, hits] = shown(record.engram_id);
    assert.ok(!seen.toLowerCase().includes(CORE) && hits === 1);

    const { archive } = exportArchive(join(root, "out"));
    delete process.env.ASTRAL_CORTEX_HOME;
    restoreArchive(archive, { homeDir: join(root, "second") });
    use("second");
    assert.deepEqual(ledger(), bytes);
    assert.ok(!indexed().includes(CORE), "restored with the key");
    const engine = new CortexEngine({});
    assert.ok(engine.verifyChains().every((c) => c.valid));
    engine.close();
  });
});
