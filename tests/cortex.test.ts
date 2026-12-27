import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import AdmZip from "adm-zip";
import { CortexEngine } from "../src/engine.js";
import { PARTITION_FILES } from "../src/ledger/store.js";
import { createAtRestCipher } from "../src/ledger/crypto.js";
import { generateInclusionProof, verifyInclusionProof, verifyOtsFile } from "../src/proofs/merkle.js";
import { classifyIntentDeterministic, verifyFolioCitations } from "../src/folio/folio.js";
import { createCortexMcpServer } from "../src/mcp/server.js";

function makeTempEnv() {
  const root = mkdtempSync(join(tmpdir(), "astral-cortex-test-"));
  const homeDir = join(root, "home");
  const vaultDir = join(root, "vault");
  const fixturesDir = join(root, "fixtures");
  return { root, homeDir, vaultDir, fixturesDir };
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Synthesizes a valid RAR4 uncompressed (method 0x30 = Store) archive containing a single file,
 * so the node-unrar-js WASM unpacker is verified end-to-end without external binaries.
 */
function buildMinimalRar4(filename: string, data: Buffer): Buffer {
  // RAR4 signature (7 bytes)
  const sig = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]);

  // Archive header (type 0x73, size 13)
  const mainBody = Buffer.alloc(11);
  mainBody[0] = 0x73; // HEAD_TYPE = MAIN_HEAD
  mainBody.writeUInt16LE(0x0000, 1); // FLAGS
  mainBody.writeUInt16LE(13, 3); // HEAD_SIZE
  // 6 reserved bytes = 0
  const mainCrc = Buffer.alloc(2);
  mainCrc.writeUInt16LE(crc32(mainBody) & 0xffff, 0);
  const mainHead = Buffer.concat([mainCrc, mainBody]);

  // File header (type 0x74)
  const nameBuf = Buffer.from(filename, "utf8");
  const headSize = 32 + nameBuf.length;
  const fileBody = Buffer.alloc(headSize - 2);
  fileBody[0] = 0x74; // FILE_HEAD
  fileBody.writeUInt16LE(0x8000, 1); // FLAGS: LONG_BLOCK
  fileBody.writeUInt16LE(headSize, 3); // HEAD_SIZE
  fileBody.writeUInt32LE(data.length, 5); // PACK_SIZE
  fileBody.writeUInt32LE(data.length, 9); // UNP_SIZE
  fileBody[13] = 0x02; // HOST_OS = Win32
  fileBody.writeUInt32LE(crc32(data), 14); // FILE_CRC
  fileBody.writeUInt32LE(0x59000000, 18); // FTIME (DOS)
  fileBody[22] = 20; // UNP_VER = 2.0
  fileBody[23] = 0x30; // METHOD = Store (uncompressed)
  fileBody.writeUInt16LE(nameBuf.length, 24); // NAME_SIZE
  fileBody.writeUInt32LE(0x20, 26); // ATTR
  nameBuf.copy(fileBody, 30);

  const fileCrc = Buffer.alloc(2);
  fileCrc.writeUInt16LE(crc32(fileBody) & 0xffff, 0);
  const fileHead = Buffer.concat([fileCrc, fileBody]);

  // End of archive header (type 0x7b, size 7)
  const endBody = Buffer.from([0x7b, 0x00, 0x40, 0x07, 0x00]);
  const endCrc = Buffer.alloc(2);
  endCrc.writeUInt16LE(crc32(endBody) & 0xffff, 0);
  const endHead = Buffer.concat([endCrc, endBody]);

  return Buffer.concat([sig, mainHead, fileHead, data, endHead]);
}

test("Gate 4.1: Fixture ingestion (.zip & .rar for ChatGPT, Claude, Gemini), secret scrubbing, and 3-way partitioning", async () => {
  const env = makeTempEnv();
  const engine = new CortexEngine({ homeDir: env.homeDir, vaultDir: env.vaultDir, routerMode: "off" });

  try {
    const plantedOpenAi = "sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz123456";
    const plantedJwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const plantedPem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtestsecretpayload1234567890\n-----END RSA PRIVATE KEY-----";
    const plantedHighEntropy = "Xk9mP2vQ8rL4nT7wZ1bF6cH3jK5sD9aY";
    const longPaste = Array.from({ length: 520 }, (_, i) => `word${i}`).join(" ");

    // 1. ChatGPT .zip fixture
    const chatgptZipPath = join(env.root, "chatgpt.zip");
    const chatgptZip = new AdmZip();
    chatgptZip.addFile(
      "conversations.json",
      Buffer.from(
        JSON.stringify([
          {
            id: "conv-cgpt-1",
            title: "Cortex Architecture",
            create_time: 1735200000,
            account_email: "should-be-stripped@example.com",
            mapping: {
              n1: {
                message: {
                  author: { role: "user" },
                  create_time: 1735200001,
                  content: { parts: [`My key is ${plantedOpenAi} and token=${plantedHighEntropy}`] },
                },
              },
              n2: {
                message: {
                  author: { role: "assistant" },
                  create_time: 1735200002,
                  content: { parts: [`Here is a JWT ${plantedJwt} and PEM:\n${plantedPem}`] },
                },
              },
              n3: {
                message: {
                  author: { role: "system" },
                  create_time: 1735200003,
                  content: { parts: ["System routing context"] },
                },
              },
              n4: {
                message: {
                  author: { role: "user" },
                  create_time: 1735200004,
                  content: { parts: [longPaste] },
                },
              },
            },
          },
        ]),
        "utf8",
      ),
    );
    chatgptZip.writeZip(chatgptZipPath);

    // 2. Claude .zip fixture
    const claudeZipPath = join(env.root, "claude.zip");
    const claudeZip = new AdmZip();
    claudeZip.addFile(
      "conversations.json",
      Buffer.from(
        JSON.stringify([
          {
            uuid: "conv-claude-1",
            name: "Memoria Neural Spine",
            created_at: "2026-12-26T10:00:00Z",
            chat_messages: [
              { sender: "human", text: "Design the brainstem spine layout", created_at: "2026-12-26T10:00:01Z" },
              { sender: "assistant", text: "Grow branches outward by author role", created_at: "2026-12-26T10:00:02Z" },
            ],
          },
        ]),
        "utf8",
      ),
    );
    claudeZip.writeZip(claudeZipPath);

    // 3. Gemini .rar fixture (real RAR4 unpacked via node-unrar-js)
    const geminiRarPath = join(env.root, "gemini.rar");
    const geminiJson = Buffer.from(
      JSON.stringify([
        {
          id: "conv-gem-1",
          title: "Prompted OpenTimestamps Merkle Batching",
          time: "2026-12-26T12:00:00Z",
          prompt: "How do we anchor Merkle roots with zero content upload?",
          response: "Hash envelope_hash leaves locally and write an .ots proof file.",
        },
      ]),
      "utf8",
    );
    writeFileSync(geminiRarPath, buildMinimalRar4("MyActivity.json", geminiJson));

    const r1 = await engine.ingest(chatgptZipPath, "chatgpt", "astral-cortex");
    const r2 = await engine.ingest(claudeZipPath, "claude", "astral-cortex");
    const r3 = await engine.ingest(geminiRarPath, "gemini", "astral-cortex");

    assert.equal(r1.archive_type, "zip");
    assert.equal(r1.by_role.self, 2);
    assert.equal(r1.by_role.ai, 1);
    assert.equal(r1.by_role.other, 1);
    assert.ok(r1.secrets_scrubbed >= 4, `Expected >=4 scrubbed secrets, got ${r1.secrets_scrubbed}`);

    assert.equal(r2.ingested.length, 2);
    assert.equal(r3.archive_type, "rar");
    assert.equal(r3.ingested.length, 2);

    // Verify pasted_mixed (>500 words) flagged on long user message
    const selfPartition = engine.ledger.readPartition("self");
    const pasted = selfPartition.find((e) => e.word_count > 500);
    assert.ok(pasted, "Expected >500 word self message");
    assert.equal(pasted.pasted_mixed, true);

    // Verify strict 3-way file partitioning
    assert.ok(existsSync(join(engine.config.ledgerDir, PARTITION_FILES.self)));
    assert.ok(existsSync(join(engine.config.ledgerDir, PARTITION_FILES.ai)));
    assert.ok(existsSync(join(engine.config.ledgerDir, PARTITION_FILES.other)));

    // Verify ZERO raw secret bytes exist anywhere in ledger NDJSON or SQLite file
    const allDiskBytes = [
      readFileSync(join(engine.config.ledgerDir, PARTITION_FILES.self)),
      readFileSync(join(engine.config.ledgerDir, PARTITION_FILES.ai)),
      readFileSync(join(engine.config.ledgerDir, PARTITION_FILES.other)),
      readFileSync(engine.config.dbPath),
    ];
    for (const secret of [plantedOpenAi, plantedJwt, "MIIEowIBAAKCAQEAtestsecretpayload1234567890", plantedHighEntropy, "should-be-stripped@example.com"]) {
      for (const buf of allDiskBytes) {
        assert.equal(buf.includes(Buffer.from(secret, "utf8")), false, `Leaked secret byte sequence: ${secret.slice(0, 12)}`);
      }
    }
  } finally {
    engine.close();
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("Gate 4.2: Cryptographic hash chain, immutable versioning, redaction preserving chain, Merkle/.ots proof, and at-rest cipher", () => {
  const env = makeTempEnv();
  const engine = new CortexEngine({ homeDir: env.homeDir, vaultDir: env.vaultDir, routerMode: "off" });

  try {
    const e1 = engine.append({
      author_role: "self",
      source_platform: "manual",
      title: "Decision One",
      content: "We chose local-first SQLite with FTS5.",
      project_slug: "astral-cortex",
    });
    const e2 = engine.append({
      author_role: "self",
      source_platform: "manual",
      title: "Decision One (v2)",
      content: "We chose local-first SQLite with FTS5 and optional ONNX embeddings.",
      version_of: e1.engram_id,
      project_slug: "astral-cortex",
    });
    const e3 = engine.append({
      author_role: "self",
      source_platform: "manual",
      title: "Sensitive Note",
      content: "SUPER_SENSITIVE_PHRASE_TO_WIPE_12345",
      project_slug: "astral-cortex",
    });

    assert.equal(e2.version_of, e1.engram_id);
    assert.equal(engine.ledger.readPartition("self").length, 3);

    // Anchor Merkle batch & verify inclusion proof + .ots file
    const batch = engine.anchorBatch([e1.engram_id, e2.engram_id, e3.engram_id]);
    assert.equal(batch.leaf_count, 3);
    assert.equal(verifyOtsFile(batch.ots_path, batch.merkle_root), true);
    const proof = generateInclusionProof(batch.leaves, 1);
    assert.equal(verifyInclusionProof(e2.crypto.envelope_hash, proof, batch.merkle_root), true);

    // Redact e3 -> wipes content & salt while preserving chain integrity
    const redacted = engine.redact(e3.engram_id);
    assert.equal(redacted.redacted, true);
    assert.equal(redacted.content, null);
    assert.equal(redacted.crypto.salt, null);

    // Raw phrase must be completely gone from ledger NDJSON
    const rawSelf = readFileSync(join(engine.config.ledgerDir, PARTITION_FILES.self), "utf8");
    assert.equal(rawSelf.includes("SUPER_SENSITIVE_PHRASE_TO_WIPE_12345"), false);

    // Hash chain remains 100% valid after redaction
    const verification = engine.verifyChains();
    assert.equal(verification.every((v) => v.valid), true, JSON.stringify(verification));
    assert.equal(verification.find((v) => v.author_role === "self")?.redacted_count, 1);

    // At-rest AES-256-GCM cipher round-trip
    const cipher = createAtRestCipher("local-test-key-ref", false);
    const enc = cipher.protect("hello-cortex");
    assert.ok(enc.startsWith("aes256gcm:"));
    assert.equal(cipher.unprotect(enc), "hello-cortex");
  } finally {
    engine.close();
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("Gate 4.3: Zero-AI mode (ASTRAL_ROUTER_MODE=off) FTS5, chronological, structural & graph queries <200ms with self > ai", () => {
  const env = makeTempEnv();
  const engine = new CortexEngine({ homeDir: env.homeDir, vaultDir: env.vaultDir, routerMode: "off" });

  try {
    const aiEng = engine.append({
      author_role: "ai",
      source_platform: "claude",
      title: "Neural Spine Topology",
      content: "The neural spine topology connects cognitive sovereignty nodes.",
      created_at: "2026-12-26T08:00:00Z",
      project_slug: "memoria",
    });
    const selfEng = engine.append({
      author_role: "self",
      source_platform: "manual",
      title: "Neural Spine Topology",
      content: "The neural spine topology connects cognitive sovereignty nodes.",
      created_at: "2026-12-26T09:00:00Z",
      project_slug: "memoria",
      synapses: [{ target_id: aiEng.engram_id, relation: "provenance", weight: 0.9 }],
    });

    const t0 = performance.now();
    const hits = engine.index.search({ query: "neural spine topology" });
    const chrono = engine.index.queryChronological({ project_slug: "memoria" });
    const neighbors = engine.index.getNeighbors(selfEng.engram_id, "provenance");
    const elapsedMs = performance.now() - t0;

    assert.ok(elapsedMs < 200, `Expected <200ms zero-AI query time, got ${elapsedMs.toFixed(2)}ms`);
    assert.equal(hits.length, 2);
    assert.equal(hits[0].engram_id, selfEng.engram_id, "Expected self-authored Engram ranked strictly above ai");
    assert.ok(hits[0].score > hits[1].score);
    assert.equal(chrono.length, 2);
    assert.equal(neighbors.length, 1);
    assert.equal(neighbors[0].target_id, aiEng.engram_id);
  } finally {
    engine.close();
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("Gate 4.4: MCP fail-closed reading_off, privacy/redaction isolation, 3-tier permissions, staged Proposals, audit & mcpfs <2s", () => {
  const env = makeTempEnv();
  const engine = new CortexEngine({ homeDir: env.homeDir, vaultDir: env.vaultDir, routerMode: "off" });

  try {
    const pubEng = engine.append({
      author_role: "self",
      source_platform: "manual",
      title: "Public Cognitive Note",
      content: "Astral Cortex public search needle.",
      project_slug: "cortex",
    });
    const privEng = engine.append({
      author_role: "self",
      source_platform: "manual",
      title: "Private Diary Entry",
      content: "Astral Cortex private needle SECRET_PRIVATE_999.",
      private: true,
      project_slug: "cortex",
    });
    const redEng = engine.append({
      author_role: "self",
      source_platform: "manual",
      title: "To Be Redacted",
      content: "Astral Cortex redacted needle.",
      project_slug: "cortex",
    });
    engine.redact(redEng.engram_id);

    const readClient = { client_id: "reader-bot", tier: "read" as const };
    const suggestClient = { client_id: "memoria-ui", tier: "suggest" as const };
    const writeClient = { client_id: "trusted-agent", tier: "write" as const };

    // 1. Privacy & redaction isolation
    const searchRes = engine.policy.search(readClient, { query: "needle" });
    assert.equal(searchRes.ok, true);
    const hitIds = (searchRes.data as { hits: Array<{ engram_id: string }> }).hits.map((h) => h.engram_id);
    assert.deepEqual(hitIds, [pubEng.engram_id]);
    assert.equal(engine.policy.getEngram(readClient, privEng.engram_id).ok, false);
    assert.equal(engine.policy.getEngram(readClient, redEng.engram_id).ok, false);

    // 2. 3-tier permission enforcement
    assert.equal(engine.policy.uiCommand(readClient, "focus_node", { engram_id: pubEng.engram_id }).error, "INSUFFICIENT_TIER");
    assert.equal(engine.policy.proposeEngram(suggestClient, { title: "x", content: "y", author_role: "self" }).error, "INSUFFICIENT_TIER");

    // 3. Write tools create staged Proposals rather than mutating ledger
    const ledgerCountBefore = engine.ledger.readAll().length;
    const propRes = engine.policy.proposeEngram(writeClient, {
      title: "Proposed Memory",
      content: "Staged for HITL approval.",
      author_role: "self",
    });
    assert.equal(propRes.ok, true);
    assert.equal(engine.ledger.readAll().length, ledgerCountBefore, "MCP write tool must NEVER mutate ledger directly");
    assert.equal(engine.index.listProposals("pending").length, 1);

    // 4. cortex:// MCP Resources respond cleanly in <2000ms (mcpfs compatibility)
    const t0 = performance.now();
    for (const uri of ["cortex://status", "cortex://engrams", `cortex://engram/${pubEng.engram_id}`, "cortex://folios", "cortex://graph/spine"]) {
      const r = engine.policy.readResource(readClient, uri);
      assert.equal(r.ok, true, `Resource ${uri} failed: ${r.error}`);
    }
    assert.equal(engine.policy.readResource(readClient, `cortex://engram/${privEng.engram_id}`).ok, false);
    const resMs = performance.now() - t0;
    assert.ok(resMs < 2000, `Expected cortex:// resources <2000ms, got ${resMs.toFixed(2)}ms`);

    // 5. Global fail-closed reading_off kill switch blocks ALL tools & resources immediately
    engine.index.setReadingOff(true);
    assert.equal(engine.policy.search(writeClient, { query: "needle" }).error, "READING_OFF");
    assert.equal(engine.policy.proposeEngram(writeClient, { title: "a", content: "b", author_role: "self" }).error, "READING_OFF");
    assert.equal(engine.policy.readResource(readClient, "cortex://status").error, "READING_OFF");

    // 6. agent_audit ("Given to Agents") recorded both allowed and denied calls
    const audits = engine.index.listAudit(50);
    assert.ok(audits.length >= 10);
    assert.ok(audits.some((a) => !a.allowed && a.reason === "READING_OFF"));
    assert.ok(audits.some((a) => a.allowed && a.tool_or_resource === "cortex_search"));

    // 7. MCP Server object constructs cleanly
    const mcpServer = createCortexMcpServer(engine.policy);
    assert.ok(mcpServer);
  } finally {
    engine.close();
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("Gate 4.5: Living Folio citation verifier, self/ai section segregation, project folder threshold, and deterministic staleness", () => {
  const env = makeTempEnv();
  const engine = new CortexEngine({ homeDir: env.homeDir, vaultDir: env.vaultDir, routerMode: "off" });

  try {
    const s1 = engine.append({ author_role: "self", source_platform: "manual", title: "Self 1", content: "We decided to freeze contracts.", project_slug: "cortex-core" });
    const s2 = engine.append({ author_role: "self", source_platform: "manual", title: "Self 2", content: "Architecture uses SQLite FTS5.", project_slug: "cortex-core" });
    const a1 = engine.append({ author_role: "ai", source_platform: "claude", title: "AI 1", content: "Suggested Merkle batching.", project_slug: "cortex-core" });

    assert.equal(classifyIntentDeterministic("We decided on a contract tradeoff"), "decision");
    assert.equal(classifyIntentDeterministic("Random unclassifiable fragment"), "abstain");

    // Reject missing citation
    const missingCheck = verifyFolioCitations(
      [{ id: "sec1", heading: "My Decisions", author_scope: "self", lines: [{ text: "Uncited claim", citations: [] }] }],
      (id) => engine.ledger.getById(id),
    );
    assert.equal(missingCheck.valid, false);

    // Reject ai Engram cited inside self section
    const crossRoleCheck = verifyFolioCitations(
      [{ id: "sec1", heading: "My Decisions", author_scope: "self", lines: [{ text: "AI claim smuggled into self", citations: [a1.engram_id] }] }],
      (id) => engine.ledger.getById(id),
    );
    assert.equal(crossRoleCheck.valid, false);
    assert.ok(crossRoleCheck.errors[0].includes("self-scoped section rejects ai citation"));

    // Valid Folio exports to temp vault 05-Folio/cortex-core/architecture.md (project has 3 >= threshold)
    const folio = engine.createFolio({
      slug: "architecture",
      title: "Cortex Core Architecture",
      intent: "architecture",
      project_slug: "cortex-core",
      sections: [
        {
          id: "owner-decisions",
          heading: "Owner Decisions",
          author_scope: "self",
          lines: [
            { text: "Frozen shared contracts govern integration.", citations: [s1.engram_id] },
            { text: "Zero-AI SQLite FTS5 powers deterministic recall.", citations: [s2.engram_id] },
          ],
        },
        {
          id: "ai-notes",
          heading: "AI Suggestions",
          author_scope: "ai",
          lines: [{ text: "Merkle batching anchors proofs offline.", citations: [a1.engram_id] }],
        },
      ],
    });

    assert.equal(folio.folio_id, "fol_architecture");
    assert.equal(folio.status, "fresh");
    assert.ok(folio.export_path && folio.export_path.includes(join("05-Folio", "cortex-core", "architecture.md")));
    assert.ok(existsSync(folio.export_path));
    const md = readFileSync(folio.export_path, "utf8");
    assert.ok(md.includes(`[^${s1.engram_id}]`));

    // Appending a new linked Engram deterministically flips Folio status to stale
    engine.append({
      author_role: "self",
      source_platform: "manual",
      title: "Self 3",
      content: "Added OpenTimestamps support.",
      project_slug: "cortex-core",
    });
    const reloaded = engine.index.getFolio("fol_architecture");
    assert.equal(reloaded?.status, "stale");
  } finally {
    engine.close();
    rmSync(env.root, { recursive: true, force: true });
  }
});
