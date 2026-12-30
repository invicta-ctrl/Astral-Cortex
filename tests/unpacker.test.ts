import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import AdmZip from "adm-zip";
import { CortexEngine } from "../src/engine.js";
import { PARTITION_FILES } from "../src/ledger/store.js";
import { defaultImportDropFolders, readCursors, sweepImportDropFolders } from "../src/ingest/adapters/index.js";
import { checkUnsafePath, ingestOfficialExport, type QuarantineRecord } from "../src/ingest/unpacker.js";

const VALID_SOURCE_PLATFORMS = new Set([
  "chatgpt", "claude", "gemini", "local", "memoria", "manual", "router", "antigravity",
]);

function makeTempEnv() {
  const root = mkdtempSync(join(tmpdir(), "astral-unpacker-test-"));
  return {
    root,
    homeDir: join(root, "home"),
    vaultDir: join(root, "vault"),
    stateDir: join(root, "state"),
    importsDir: join(root, "imports"),
  };
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildMultiFileRar4(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const sig = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]);
  const mainBody = Buffer.alloc(11);
  mainBody[0] = 0x73;
  mainBody.writeUInt16LE(0x0000, 1);
  mainBody.writeUInt16LE(13, 3);
  const mainCrc = Buffer.alloc(2);
  mainCrc.writeUInt16LE(crc32(mainBody) & 0xffff, 0);

  const chunks: Buffer[] = [sig, mainCrc, mainBody];
  for (const ent of entries) {
    const nameBuf = Buffer.from(ent.name, "utf8");
    const headSize = 32 + nameBuf.length;
    const fileBody = Buffer.alloc(headSize - 2);
    fileBody[0] = 0x74;
    fileBody.writeUInt16LE(0x8000, 1);
    fileBody.writeUInt16LE(headSize, 3);
    fileBody.writeUInt32LE(ent.data.length, 5);
    fileBody.writeUInt32LE(ent.data.length, 9);
    fileBody[13] = 0x02;
    fileBody.writeUInt32LE(crc32(ent.data), 14);
    fileBody.writeUInt32LE(0x59000000, 18);
    fileBody[22] = 20;
    fileBody[23] = 0x30; // Store (uncompressed)
    fileBody.writeUInt16LE(nameBuf.length, 24);
    fileBody.writeUInt32LE(0x20, 26);
    nameBuf.copy(fileBody, 30);
    const fileCrc = Buffer.alloc(2);
    fileCrc.writeUInt16LE(crc32(fileBody) & 0xffff, 0);
    chunks.push(fileCrc, fileBody, ent.data);
  }

  const endBody = Buffer.from([0x7b, 0x00, 0x40, 0x07, 0x00]);
  const endCrc = Buffer.alloc(2);
  endCrc.writeUInt16LE(crc32(endBody) & 0xffff, 0);
  chunks.push(endCrc, endBody);
  return Buffer.concat(chunks);
}

function readQuarantine(homeDir: string): QuarantineRecord[] {
  const qPath = join(homeDir, "_astral", "queues", "quarantine.jsonl");
  if (!existsSync(qPath)) return [];
  return readFileSync(qPath, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l) as QuarantineRecord);
}

function assertSavedContractInvariants(engrams: Array<{
  shelf: string;
  source_platform: string;
  source_app?: string | null;
  idempotency_key?: string | null;
  title: string;
  project_slug: string | null;
  tags: string[];
}>) {
  for (const e of engrams) {
    assert.equal(e.shelf, "saved", "archive imports MUST land on shelf='saved'");
    assert.ok(VALID_SOURCE_PLATFORMS.has(e.source_platform), `invalid source_platform: ${e.source_platform}`);
    assert.ok(e.title.length >= 1 && e.title.length <= 512, `title out of schema bounds: ${e.title.length}`);
    assert.ok(e.project_slug === null || /^[a-z0-9][a-z0-9-]{0,63}$/.test(e.project_slug), `invalid project_slug: ${e.project_slug}`);
    assert.ok(typeof e.idempotency_key === "string" && /^archive:[a-z0-9-]+:[^:]+:[^:]+:[0-9a-f]{16}$/.test(e.idempotency_key), `bad idempotency_key: ${e.idempotency_key}`);
    assert.ok(e.tags.includes("layer:archive-import"), "missing layer:archive-import tag");
    assert.ok(e.tags.some((t) => t.startsWith("source:") && t.length <= 64), "missing source:<provider> tag");
  }
}

test("Unpacker safety guards: binary skipping, path-traversal, 50MB/size cap, 100:1 zip-bomb abort, quarantine isolation", async () => {
  const env = makeTempEnv();
  const engine = new CortexEngine({ homeDir: env.homeDir, vaultDir: env.vaultDir, routerMode: "off" });
  try {
    // Unit check unsafe path detector
    assert.ok(checkUnsafePath("../evil.json"));
    assert.ok(checkUnsafePath("dir/../../evil.json"));
    assert.ok(checkUnsafePath("/etc/passwd.json"));
    assert.ok(checkUnsafePath("\\windows\\evil.json"));
    assert.ok(checkUnsafePath("C:\\temp\\evil.json"));
    assert.ok(checkUnsafePath("bad\0name.json"));
    assert.equal(checkUnsafePath("conversations.json"), null);
    assert.equal(checkUnsafePath("Takeout/Gemini/MyActivity.html"), null);

    // Build zip with: valid json, binary media files, path traversal, corrupt json, and 100:1 zip bomb
    const validChat = JSON.stringify([
      {
        uuid: "safe-conv-1",
        name: "Safe Claude Thread",
        created_at: "2026-12-29T00:00:00Z",
        chat_messages: [
          { sender: "human", text: "Hello from safe entry", created_at: "2026-12-29T00:00:01Z" },
          { sender: "assistant", text: "Valid sibling entry survived guards", created_at: "2026-12-29T00:00:02Z" },
        ],
      },
    ]);
    const zip = new AdmZip();
    const rawTraversalName = "../escape.json";
    const placeholder = "xx/escape.json";
    assert.equal(rawTraversalName.length, placeholder.length);
    // Add traversal entry FIRST to prove valid sibling entries after it still ingest cleanly
    zip.addFile(placeholder, Buffer.from("[]", "utf8"));
    zip.addFile("media/photo.png", Buffer.alloc(128, 0x89));
    zip.addFile("media/clip.mp4", Buffer.alloc(128, 0x00));
    zip.addFile("bin/tool.exe", Buffer.alloc(64, 0x4d));
    zip.addFile("docs/report.pdf", Buffer.alloc(64, 0x25));
    zip.addFile("nested/sub.zip", Buffer.alloc(64, 0x50));
    zip.addFile("broken.json", Buffer.from("{not valid json", "utf8"));
    // Deflated highly-compressible payload: 256 KB of 'A' compresses to <400 bytes (>600:1 ratio)
    zip.addFile("bomb.json", Buffer.alloc(256 * 1024, 0x41));
    zip.addFile("conversations.json", Buffer.from(validChat, "utf8"));
    const zipBuf = zip.toBuffer();
    // Patch both local file header and central directory occurrences
    let idx = 0;
    while ((idx = zipBuf.indexOf(placeholder, idx)) !== -1) {
      zipBuf.write(rawTraversalName, idx, "utf8");
      idx += rawTraversalName.length;
    }
    const zipPath = join(env.root, "guarded.zip");
    writeFileSync(zipPath, zipBuf);

    const report = await engine.ingest(zipPath, "claude", "safety-test");
    assert.equal(report.ingested.length, 2);
    assertSavedContractInvariants(report.ingested);
    assert.ok(report.quarantined >= 3, `Expected >=3 quarantined entries, got ${report.quarantined}`);
    assert.ok((report.quarantine_reasons.path_traversal ?? 0) >= 1);
    assert.ok((report.quarantine_reasons.zip_bomb_ratio ?? 0) >= 1);
    assert.ok((report.quarantine_reasons.invalid_json ?? 0) >= 1);

    const qLines = readQuarantine(env.homeDir);
    assert.equal(qLines.length, report.quarantined);

    // Live streaming byte-cap check (maxEntryBytes override so test stays fast & light)
    const bigZipPath = join(env.root, "oversize.zip");
    const bigZip = new AdmZip();
    bigZip.addFile("big.md", Buffer.alloc(128 * 1024, 0x42));
    bigZip.addFile("tiny.md", Buffer.from("## User\nKeep tiny file\n## Assistant\nKept!", "utf8"));
    bigZip.writeZip(bigZipPath);

    const bigRep = await ingestOfficialExport(bigZipPath, "markdown", engine.ledger, {
      cortexHome: env.homeDir,
      index: engine.index,
      maxEntryBytes: 32 * 1024,
    });
    assert.equal(bigRep.ingested.length, 2);
    assert.ok((bigRep.quarantine_reasons.entry_too_large ?? 0) >= 1);

    // RAR path-traversal rejection + binary skipping + valid sibling
    const rarPath = join(env.root, "guarded.rar");
    const rarPayload = Buffer.from(JSON.stringify([
      { id: "gem-safe-1", title: "Prompted Safe RAR", time: "2026-12-29T01:00:00Z", prompt: "Safe prompt", response: "Safe reply" },
    ]), "utf8");
    writeFileSync(rarPath, buildMultiFileRar4([
      { name: "..\\..\\evil.json", data: Buffer.from("[]", "utf8") },
      { name: "image.jpg", data: Buffer.alloc(32, 0xff) },
      { name: "MyActivity.json", data: rarPayload },
    ]));
    const rarRep = await engine.ingest(rarPath, "gemini", "safety-test");
    assert.equal(rarRep.archive_type, "rar");
    assert.equal(rarRep.ingested.length, 2);
    assert.equal(rarRep.quarantine_reasons.path_traversal, 1);

    // Corrupt archive quarantined cleanly without crashing
    const corruptZip = join(env.root, "corrupt.zip");
    writeFileSync(corruptZip, Buffer.from("definitely not a zip", "utf8"));
    const corruptRep = await engine.ingest(corruptZip, "auto");
    assert.equal(corruptRep.ingested.length, 0);
    assert.equal(corruptRep.quarantine_reasons.corrupt_archive, 1);
  } finally {
    engine.close();
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("Idempotency & superset deduplication + secret scrubbing + shelf='saved'", async () => {
  const env = makeTempEnv();
  const engine = new CortexEngine({ homeDir: env.homeDir, vaultDir: env.vaultDir, routerMode: "off" });
  try {
    const secret = ["sk", "proj", "UnpackerSecretTest9876543210ABCDE"].join("-");
    const conv1 = {
      id: "cgpt-idem-1",
      title: `Debug with ${secret}`,
      create_time: 1735400000,
      mapping: {
        a: { message: { author: { role: "user" }, create_time: 1735400001, content: { parts: [`First question ${secret}`] } } },
        b: { message: { author: { role: "assistant" }, create_time: 1735400002, content: { parts: ["First answer"] } } },
      },
    };
    const f1 = join(env.root, "export-v1.json");
    writeFileSync(f1, JSON.stringify([conv1]), "utf8");

    const r1 = await engine.ingest(f1, "auto", "idem-proj");
    assert.equal(r1.provider, "chatgpt");
    assert.equal(r1.platform, "chatgpt");
    assert.equal(r1.archive_type, "json");
    assert.equal(r1.ingested.length, 2);
    assert.equal(r1.skipped_duplicates, 0);
    assert.ok(r1.secrets_scrubbed >= 2);
    assertSavedContractInvariants(r1.ingested);

    // Zero raw secrets on disk
    const selfRaw = readFileSync(join(engine.config.ledgerDir, PARTITION_FILES.self), "utf8");
    assert.equal(selfRaw.includes(secret), false);
    assert.equal(readFileSync(engine.config.dbPath).includes(Buffer.from(secret, "utf8")), false);

    // Re-import identical export -> 0 ingested, 2 skipped_duplicates
    const r2 = await engine.ingest(f1, "auto", "idem-proj");
    assert.equal(r2.ingested.length, 0);
    assert.equal(r2.skipped_duplicates, 2);

    // Superset export: same conv1 + appended turn + new conv2 -> only new turns ingested
    const conv1Superset = {
      ...conv1,
      mapping: {
        ...conv1.mapping,
        c: { message: { author: { role: "user" }, create_time: 1735400003, content: { parts: ["Follow-up turn"] } } },
      },
    };
    const conv2 = {
      id: "cgpt-idem-2",
      title: "Second Thread",
      create_time: 1735400100,
      messages: [
        { role: "user", content: "Brand new thread prompt", create_time: 1735400101 },
        { role: "assistant", content: "Brand new thread reply", create_time: 1735400102 },
      ],
    };
    const f2 = join(env.root, "export-v2.json");
    writeFileSync(f2, JSON.stringify([conv1Superset, conv2]), "utf8");

    const r3 = await engine.ingest(f2, "chatgpt", "idem-proj");
    assert.equal(r3.skipped_duplicates, 2);
    assert.equal(r3.ingested.length, 3);
    assertSavedContractInvariants(r3.ingested);

    // Follow-up turn must chain provenance synapse back to original assistant turn
    const followUp = r3.ingested.find((e) => e.content === "Follow-up turn");
    assert.ok(followUp && followUp.synapses[0]?.target_id === r1.ingested[1]!.engram_id);

    // Hash chains remain valid
    assert.ok(engine.verifyChains().every((v) => v.valid));
  } finally {
    engine.close();
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("Multi-provider parsers & auto-detection: Takeout HTML, Markdown, Grok, DeepSeek, Perplexity", async () => {
  const env = makeTempEnv();
  const engine = new CortexEngine({ homeDir: env.homeDir, vaultDir: env.vaultDir, routerMode: "off" });
  try {
    // 1. Google Takeout Gemini HTML (with script/style stripped)
    const gemHtml = join(env.root, "Gemini_MyActivity.html");
    writeFileSync(
      gemHtml,
      `<html><head><title>Gemini Apps Activity</title><style>.x{color:red}</style></head><body>
      <script>alert("should-be-stripped")</script>
      <div class="outer-cell"><div class="content-cell">
        Prompted Explain Merkle trees<br>
        Merkle trees hash leaves pairwise.<br>
        Dec 26, 2026, 12:00:00 PM UTC
      </div></div></body></html>`,
      "utf8",
    );
    const rGemHtml = await engine.ingest(gemHtml, "auto");
    assert.equal(rGemHtml.platform, "gemini");
    assert.equal(rGemHtml.archive_type, "html");
    assert.equal(rGemHtml.ingested.length, 2);
    assertSavedContractInvariants(rGemHtml.ingested);
    assert.ok(rGemHtml.ingested.every((e) => !e.content?.includes("should-be-stripped")));

    // Prepend a newer card to verify superset Takeout HTML idempotency
    writeFileSync(
      gemHtml,
      `<html><head><title>Gemini Apps Activity</title></head><body>
      <div class="outer-cell"><div class="content-cell">
        Prompted New question<br>New answer<br>Dec 27, 2026, 12:00:00 PM UTC
      </div></div>
      <div class="outer-cell"><div class="content-cell">
        Prompted Explain Merkle trees<br>
        Merkle trees hash leaves pairwise.<br>
        Dec 26, 2026, 12:00:00 PM UTC
      </div></div></body></html>`,
      "utf8",
    );
    const rGemHtml2 = await engine.ingest(gemHtml, "auto");
    assert.equal(rGemHtml2.skipped_duplicates, 2);
    assert.equal(rGemHtml2.ingested.length, 2);

    // 2. Generic Google Takeout HTML -> source_platform: "local"
    const genHtml = join(env.root, "SearchActivity.html");
    writeFileSync(
      genHtml,
      `<html><head><title>My Activity</title></head><body>
      <div class="outer-cell"><div class="content-cell">
        Searched for sqlite fts5 ranking<br>Dec 25, 2026, 10:00:00 AM UTC
      </div></div></body></html>`,
      "utf8",
    );
    const rGenHtml = await engine.ingest(genHtml, "auto");
    assert.equal(rGenHtml.platform, "local");
    assert.equal(rGenHtml.ingested.length, 1);
    assert.equal(rGenHtml.ingested[0]!.source_app, "google-takeout-html");

    // 3. Markdown multi-turn export + standalone fallback
    const mdMulti = join(env.root, "chat-export.md");
    writeFileSync(
      mdMulti,
      `---\ntitle: Architecture Chat\ndate: 2026-12-28T05:00:00Z\n---\n\n## User\nShould we use streaming unzip?\n\n## Assistant\nYes, yauzl prevents RAM spikes.\n\n**User:** Thanks!\n`,
      "utf8",
    );
    const rMd = await engine.ingest(mdMulti, "auto");
    assert.equal(rMd.platform, "local");
    assert.equal(rMd.archive_type, "md");
    assert.equal(rMd.ingested.length, 3);
    assert.equal(rMd.ingested[0]!.source_app, "markdown-export");
    assert.equal(rMd.ingested[0]!.author_role, "self");
    assert.equal(rMd.ingested[1]!.author_role, "ai");
    assertSavedContractInvariants(rMd.ingested);

    const mdNote = join(env.root, "standalone.md");
    writeFileSync(mdNote, "# Standalone Note\nPlain knowledge note with no turn headers.\n", "utf8");
    const rNote = await engine.ingest(mdNote, "markdown");
    assert.equal(rNote.ingested.length, 1);
    assert.equal(rNote.ingested[0]!.author_role, "self");
    assert.equal(rNote.ingested[0]!.source_platform, "local");

    // 4. Grok JSON
    const grokFile = join(env.root, "prod-grok-backend.json");
    writeFileSync(grokFile, JSON.stringify({
      conversations: [
        {
          conversation: { id: "grok-1", title: "Grok Thread", create_time: "2026-12-28T06:00:00Z" },
          responses: [
            { response: { _id: "r1", sender: "human", message: "Compare Rust and Zig", create_time: "2026-12-28T06:00:01Z" } },
            { response: { _id: "r2", sender: "assistant", message: "Rust enforces borrow checking; Zig favors comptime.", create_time: "2026-12-28T06:00:02Z" } },
          ],
        },
      ],
    }), "utf8");
    const rGrok = await engine.ingest(grokFile, "auto");
    assert.equal(rGrok.provider, "grok");
    assert.equal(rGrok.platform, "local");
    assert.equal(rGrok.ingested.length, 2);
    assert.equal(rGrok.ingested[0]!.source_app, "grok");
    assert.ok(rGrok.ingested[0]!.tags.includes("source:grok"));
    assertSavedContractInvariants(rGrok.ingested);

    // 5. DeepSeek JSON (THINK fragment MUST be stripped)
    const dsFile = join(env.root, "deepseek-conversations.json");
    writeFileSync(dsFile, JSON.stringify([
      {
        id: "ds-1",
        title: "DeepSeek Thread",
        inserted_at: "2026-12-28T07:00:00Z",
        mapping: {
          n1: {
            message: {
              id: "m1",
              inserted_at: "2026-12-28T07:00:01Z",
              fragments: [{ type: "REQUEST", content: "Explain WAL checkpoints" }],
            },
          },
          n2: {
            message: {
              id: "m2",
              inserted_at: "2026-12-28T07:00:02Z",
              fragments: [
                { type: "THINK", content: "SECRET_DEEPSEEK_COT" },
                { type: "RESPONSE", content: "PASSIVE checkpoint merges frames safely." },
              ],
            },
          },
        },
      },
    ]), "utf8");
    const rDs = await engine.ingest(dsFile, "auto");
    assert.equal(rDs.provider, "deepseek");
    assert.equal(rDs.platform, "local");
    assert.equal(rDs.ingested.length, 2);
    assert.equal(rDs.ingested[0]!.source_app, "deepseek");
    assert.ok(rDs.ingested.every((e) => !e.content?.includes("SECRET_DEEPSEEK_COT")));
    assertSavedContractInvariants(rDs.ingested);

    // 6. Perplexity JSON
    const pplxFile = join(env.root, "perplexity-export.json");
    writeFileSync(pplxFile, JSON.stringify({
      threads: [
        {
          uuid: "pplx-1",
          title: "Perplexity Research",
          created_at: "2026-12-28T08:00:00Z",
          entries: [
            { query: "Latest SQLite FTS5 features?", answer: "Porter stemming and bm25 ranking." },
          ],
        },
      ],
    }), "utf8");
    const rPplx = await engine.ingest(pplxFile, "auto");
    assert.equal(rPplx.provider, "perplexity");
    assert.equal(rPplx.platform, "local");
    assert.equal(rPplx.ingested.length, 2);
    assert.equal(rPplx.ingested[0]!.source_app, "perplexity");
    assertSavedContractInvariants(rPplx.ingested);
  } finally {
    engine.close();
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("Watched drop folders: env resolution, SHA-256 receipt, imported/ move, collision suffix, and skip duplicate", async () => {
  const env = makeTempEnv();
  const engine = new CortexEngine({ homeDir: env.homeDir, vaultDir: env.vaultDir, routerMode: "off" });
  const prevImports = process.env.ASTRAL_IMPORTS_DIR;
  const prevDrop = process.env.ASTRAL_VAULT_DROPZONE;
  const prevVault = process.env.ASTRAL_CORTEX_VAULT;
  try {
    process.env.ASTRAL_IMPORTS_DIR = env.importsDir;
    delete process.env.ASTRAL_VAULT_DROPZONE;
    process.env.ASTRAL_CORTEX_VAULT = env.vaultDir;
    const folders = defaultImportDropFolders(env.stateDir);
    assert.equal(folders.length, 2);
    assert.equal(folders[0], env.importsDir);
    assert.equal(folders[1], join(env.vaultDir, "90-Imports", "Dropzone"));

    mkdirSync(env.importsDir, { recursive: true });
    mkdirSync(join(env.importsDir, "imported"), { recursive: true });
    // Ignored file already inside imported/
    writeFileSync(join(env.importsDir, "imported", "already.md"), "## User\nShould not rescan\n", "utf8");

    const payload = JSON.stringify([
      {
        uuid: "drop-claude-1",
        name: "Dropped Archive",
        chat_messages: [
          { sender: "human", text: "Dropped prompt", created_at: "2026-12-29T02:00:00Z" },
          { sender: "assistant", text: "Dropped answer", created_at: "2026-12-29T02:00:01Z" },
        ],
      },
    ]);
    const dropFile = join(env.importsDir, "conversations.json");
    writeFileSync(dropFile, payload, "utf8");

    // Sweep 1: ingests, records SHA-256 receipt, moves into imported/
    const rep1 = await sweepImportDropFolders(engine, { stateDir: env.stateDir });
    assert.equal(rep1.archives_scanned, 1);
    assert.equal(rep1.archives_ingested, 1);
    assert.equal(rep1.archives_skipped, 0);
    assert.equal(rep1.turns_ingested, 2);
    assert.equal(existsSync(dropFile), false);
    assert.equal(existsSync(join(env.importsDir, "imported", "conversations.json")), true);

    const store = readCursors(join(env.stateDir, "ingest-cursors.json"));
    const receipts = Object.values(store.imported_archives ?? {});
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0]!.provider, "claude");
    assert.equal(receipts[0]!.ingested, 2);

    // Sweep 2: re-drop exact same file with same name -> skipped via SHA-256 receipt and moved with timestamp collision suffix
    writeFileSync(dropFile, payload, "utf8");
    const rep2 = await sweepImportDropFolders(engine, { stateDir: env.stateDir });
    assert.equal(rep2.archives_scanned, 1);
    assert.equal(rep2.archives_ingested, 0);
    assert.equal(rep2.archives_skipped, 1);
    assert.equal(existsSync(dropFile), false);
    const importedFiles = readdirSync(join(env.importsDir, "imported"));
    assert.ok(importedFiles.some((f) => f.startsWith("conversations-") && f.endsWith(".json")));
  } finally {
    if (prevImports === undefined) delete process.env.ASTRAL_IMPORTS_DIR; else process.env.ASTRAL_IMPORTS_DIR = prevImports;
    if (prevDrop === undefined) delete process.env.ASTRAL_VAULT_DROPZONE; else process.env.ASTRAL_VAULT_DROPZONE = prevDrop;
    if (prevVault === undefined) delete process.env.ASTRAL_CORTEX_VAULT; else process.env.ASTRAL_CORTEX_VAULT = prevVault;
    engine.close();
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("Wave 1 Gate Patch: title clamping, slug sanitization, symlink/ratio/budget guards, secret+quarantine scrubbing, 1e18 timestamp, prepend-proof idempotency, quarantined/ move", async () => {
  const env = makeTempEnv();
  const engine = new CortexEngine({ homeDir: env.homeDir, vaultDir: env.vaultDir, routerMode: "off" });
  try {
    // 1. >600-char title with secrets + invalid project_slug + 1e18 timestamp + GitHub/Stripe/Slack tokens
    const ghPat = ["github", "pat", "11ABCDEFG0123456789", "abcdefghijklmnop"].join("_");
    const stripeKey = ["sk", "live", "51AbCdEfGhIjKlMnOpQrStUvWxYz"].join("_");
    const slackTok = ["xoxb", "1234567890", "1234567890", "AbCdEfGhIjKl"].join("-");
    const hugeTitle = `${ghPat} ` + "T".repeat(650) + ` ${stripeKey}`;
    const badTsFile = join(env.root, "edge-fields.json");
    writeFileSync(badTsFile, JSON.stringify([
      {
        id: "edge-1",
        title: hugeTitle,
        create_time: 1e18,
        messages: [
          { role: "user", content: `Tokens: ${ghPat} ${stripeKey} ${slackTok}`, create_time: 1e18 },
          { role: "user", content: "ok", create_time: 1735400001 },
          { role: "user", content: "ok", create_time: 1735400002 },
        ],
      },
    ]), "utf8");

    const rEdge = await engine.ingest(badTsFile, "chatgpt", "My Invalid/Slug!! " + "x".repeat(80));
    assert.equal(rEdge.ingested.length, 3);
    assertSavedContractInvariants(rEdge.ingested);
    assert.ok(rEdge.ingested[0]!.title.length <= 512);
    assert.ok(rEdge.ingested[0]!.project_slug && rEdge.ingested[0]!.project_slug.length <= 64);
    assert.ok(/^[a-z0-9][a-z0-9-]{0,63}$/.test(rEdge.ingested[0]!.project_slug!));
    // Verify none of the raw tokens landed on disk
    const selfRaw = readFileSync(join(engine.config.ledgerDir, PARTITION_FILES.self), "utf8");
    for (const secret of [ghPat, stripeKey, slackTok]) {
      assert.equal(selfRaw.includes(secret), false, `Secret leaked: ${secret.slice(0, 12)}`);
    }

    // 2. Prepend-proof idempotency: prepend an older turn with NO message IDs -> existing turns 0 dupes!
    const prependFile = join(env.root, "prepend.json");
    writeFileSync(prependFile, JSON.stringify([
      {
        id: "edge-1",
        title: "Clean Title",
        create_time: 1735400000,
        messages: [
          { role: "user", content: "Prepended earlier turn", create_time: 1735399999 },
          { role: "user", content: `Tokens: ${ghPat} ${stripeKey} ${slackTok}`, create_time: 1e18 },
          { role: "user", content: "ok", create_time: 1735400001 },
          { role: "user", content: "ok", create_time: 1735400002 },
        ],
      },
    ]), "utf8");
    const rPrepend = await engine.ingest(prependFile, "chatgpt", "idem-prepend");
    assert.equal(rPrepend.skipped_duplicates, 3, "Existing turns must dedupe even when an earlier turn is prepended");
    assert.equal(rPrepend.ingested.length, 1);
    assert.equal(rPrepend.ingested[0]!.content, "Prepended earlier turn");

    // 3. Quarantine log must scrub secrets inside entry filename / detail
    const secretNameZipPath = join(env.root, "secret-name.zip");
    const secretZip = new AdmZip();
    const badName = `bad-${ghPat}.json`;
    secretZip.addFile(badName, Buffer.from("{broken", "utf8"));
    secretZip.writeZip(secretNameZipPath);
    const rSecName = await engine.ingest(secretNameZipPath, "auto");
    assert.equal(rSecName.quarantine_reasons.invalid_json, 1);
    const qRaw = readFileSync(join(env.homeDir, "_astral", "queues", "quarantine.jsonl"), "utf8");
    assert.equal(qRaw.includes(ghPat), false, "Quarantine log must scrub secrets from entry filenames");

    // 4. ZIP symlink rejection + lying-header compressedSize=0 guard + aggregate maxTotalBytes budget
    const symZip = new AdmZip();
    symZip.addFile("link.json", Buffer.from("[]", "utf8"));
    const symEntry = symZip.getEntry("link.json")!;
    // Unix S_IFLNK (0o120000) in upper 16 bits of externalFileAttributes
    symEntry.attr = ((0o120000 | 0o777) << 16) >>> 0;
    symZip.addFile("part1.md", Buffer.alloc(24 * 1024, 0x61));
    symZip.addFile("part2.md", Buffer.alloc(24 * 1024, 0x62));
    const symZipPath = join(env.root, "symlink-and-budget.zip");
    symZip.writeZip(symZipPath);
    const rSym = await ingestOfficialExport(symZipPath, "markdown", engine.ledger, {
      cortexHome: env.homeDir,
      index: engine.index,
      maxEntryBytes: 32 * 1024,
      maxTotalBytes: 32 * 1024,
    });
    assert.equal(rSym.quarantine_reasons.symlink_entry, 1);
    assert.equal(rSym.quarantine_reasons.archive_too_large, 1);

    // 5. Lying header: patch compressedSize=0 & uncompressedSize=10 in ZIP central directory on compressed bomb (>64 KB)
    const zeroZip = new AdmZip();
    zeroZip.addFile("lying.json", Buffer.alloc(80 * 1024, 0x41));
    const zeroBuf = zeroZip.toBuffer();
    const cdOffset = zeroBuf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    assert.ok(cdOffset >= 0);
    zeroBuf.writeUInt32LE(0, cdOffset + 20); // compressed size = 0
    zeroBuf.writeUInt32LE(10, cdOffset + 24); // lying uncompressed size = 10
    const zeroZipPath = join(env.root, "lying-zero.zip");
    writeFileSync(zeroZipPath, zeroBuf);
    const rZero = await engine.ingest(zeroZipPath, "auto");
    assert.equal(rZero.ingested.length, 0);
    assert.ok((rZero.quarantine_reasons.zip_bomb_ratio ?? 0) + (rZero.quarantine_reasons.corrupt_entry ?? 0) >= 1);

    // 6. Drop-folder moves corrupt (0 ingested, >0 quarantined) archive to quarantined/ instead of imported/
    mkdirSync(env.importsDir, { recursive: true });
    const badDrop = join(env.importsDir, "corrupt-drop.zip");
    writeFileSync(badDrop, Buffer.from("not a zip archive", "utf8"));
    const dropRep = await sweepImportDropFolders(engine, { dropFolders: [env.importsDir], stateDir: env.stateDir });
    assert.equal(dropRep.archives_quarantined, 1);
    assert.equal(existsSync(badDrop), false);
    assert.equal(existsSync(join(env.importsDir, "quarantined", "corrupt-drop.zip")), true);
    assert.equal(existsSync(join(env.importsDir, "imported", "corrupt-drop.zip")), false);
    // Re-dropping same corrupt bytes skips via SHA-256 receipt and moves back to quarantined/
    writeFileSync(badDrop, Buffer.from("not a zip archive", "utf8"));
    const dropRep2 = await sweepImportDropFolders(engine, { dropFolders: [env.importsDir], stateDir: env.stateDir });
    assert.equal(dropRep2.archives_skipped, 1);
    assert.equal(existsSync(badDrop), false);
    assert.equal(readdirSync(join(env.importsDir, "quarantined")).some((f) => f.startsWith("corrupt-drop-") && f.endsWith(".zip")), true);
  } finally {
    engine.close();
    rmSync(env.root, { recursive: true, force: true });
  }
});
