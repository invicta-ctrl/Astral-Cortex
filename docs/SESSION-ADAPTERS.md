# Astral Cortex Session Adapters & Future-Agent Blueprint

This document defines the deterministic, **zero-token / zero-billing** session ingestion architecture for Astral Cortex (`v1.2.0` contract compliant) and provides the exact drop-in blueprints for **Codex**, future AI coding agents, and new MCP servers routed through `astral-router`.

---

## 1. `SessionAdapter` Contract & Invariants

All runtime adapters live under `cortex/src/ingest/adapters/` and implement `SessionAdapter` (`src/ingest/adapters/types.ts`):

```ts
export interface CursorEntry {
  path: string;
  mtimeMs: number;
  size: number;
  lastLineOrIndex: number;
  sessionId: string;
  contentHash: string;
}

export interface SessionAdapter {
  readonly id: "claude-code" | "gemini-cli" | "antigravity";
  readonly sourcePlatform: SourcePlatform;
  readonly sourceApp: string;
  discoverFiles(): string[];
  parseIncremental(filePath: string, cursor?: CursorEntry): ParsedSessionChunk | null;
}
```

### Mandatory Invariants
1. **Strictly Zero-Token & Offline:** Adapters MUST NOT import LLM SDKs, invoke `fetch`/`http`/`https`, or spawn billable AI CLIs.
2. **Contract `v1.2.0` Compliance:** Never add fields outside `contracts/schemas/engram.schema.json` (`"additionalProperties": false`). Encode layer/source/session metadata strictly inside `tags[]`:
   - `layer:ai-session` (`self` & `ai` turns)
   - `layer:tool` (`other` compact 1-line tool summaries, `<= 240` chars, capped `<= 500` chars)
   - `layer:artifact` (optional finished `walkthrough.md` / `task.md` artifacts)
   - `source:<source_app>` (e.g., `source:claude-code`, `source:gemini-cli`, `source:antigravity`)
   - `session:<short_id>`
3. **3-Layer Knowledge Separation:**
   - Every auto-ingested record uses **`shelf: "saved"`** exclusively (never `"kept"`).
   - **Folio Staleness Isolation:** `CortexIndex.indexEngram()` flips Living Folios to `status: "stale"` **only when `shelf === "kept"`**. Auto-ingested `saved` turns still carry `project_slug` and link to up to 3 `kept` project nodes via `inferred` synapses (`weight: 0.4`), without spamming stale alerts on human Folios.
4. **Secret Scrubbing Before Write:** `scrubSecrets()` runs in `CortexEngine.append()` before any byte hits disk or SQLite.
5. **Incremental Cursor & Idempotency:** `ingest-watch` tracks `{ path, mtimeMs, size, lastLineOrIndex, sessionId, contentHash }` in `ai-sessions/state/ingest-cursors.json` and short-circuits unchanged files in ~0ms. Duplicate turns are also rejected by `idempotency_key = session:<session_id>:<turn_index>:<content_hash>`.

### Active Runtime Adapters
- **`claude-code.ts`**: Scans `$CLAUDE_CONFIG_DIR/projects/**/*.jsonl` (fallback `%USERPROFILE%\.claude\projects\**\*.jsonl`) or explicit `transcript_path` from `SessionEnd`. Strips `thinking`, base64 images, and massive tool dumps.
- **`gemini-cli.ts`**: Scans `$GEMINI_CLI_HOME/.gemini/tmp/*/chats/*.json` (fallback `%USERPROFILE%\.gemini\tmp\*\chats\*.json`). Defensively parses message arrays and strips system noise/thinking blobs.
- **`antigravity.ts`**: Scans `%USERPROFILE%\.gemini\antigravity\brain\<uuid>\.system_generated\logs\transcript_full.jsonl` (fallback `transcript.jsonl`) and `%USERPROFILE%\.gemini\antigravity-cli\brain\...`, deduplicating by conversation UUID and ignoring `antigravity-backup`/`antigravity-ide`. Strips `<USER_REQUEST>`/`<ADDITIONAL_METADATA>` XML wrappers and `thinking`.

---

## 2. Drop-In Blueprint: Codex Adapter (Deferred Until `v1.3.0`)

Codex is intentionally excluded from runtime code right now to preserve strict `v1.2.0` contract freeze compliance. When ready to enable Codex:

1. **Coordinated Contract Bump (`v1.3.0`):**
   - Update `contracts/schemas/engram.schema.json` to add `"codex"` to `source_platform.enum` (and bump `CORTEX_CONTRACT.md` + `cortex/src/types.ts` + Memoria consumer in lockstep).
2. **Create `cortex/src/ingest/adapters/codex.ts`:**
   - **Discovery:** Resolve `CODEX_HOME` (fallback `%USERPROFILE%\.codex`), scanning `sessions/` and `archived_sessions/` for `rollout-*.jsonl` (and optional `.jsonl.zst` via streaming zstd decompress if compressed).
   - **Windows Codex Desktop Symlink Caveat:** On Windows, Codex Desktop may place junction/symlink directories under `%USERPROFILE%\.codex\sessions`. Always follow symlinks carefully with `realpathSync` cycle guards and deduplicate by resolved path + session UUID.
   - **Parsing Pattern (reuse from `bridge/src/codexSessions.ts`):**
     - Extract `session_id` and `cwd` from `session_meta` lines (head/tail bounded scan).
     - Parse `response_item` records: map `user` role (stripping `# Context from my IDE setup:` boilerplate up to `my request for codex`) -> `author_role: "self"`, `assistant` text -> `author_role: "ai"`, and compact function/tool call summaries -> `author_role: "other"` (`layer:tool`, `<= 240` chars).
   - **Register in `src/ingest/adapters/index.ts`:** Add `new CodexAdapter()` to `createAdapters()` and `"codex"` to `WatchSourceFilter`.
3. **Hook Wiring:** Add a `Stop` / `SessionEnd` detached command hook calling `node "<router>/plugin/hooks/ingest-detach.js" codex`.

---

## 3. Adding Future Agents (Cursor, OpenCode, etc.)

1. Implement `SessionAdapter` in `cortex/src/ingest/adapters/<agent>.ts` (`discoverFiles()` + `parseIncremental()`).
2. Emit `layer:ai-session` (`self`/`ai`) and optional `layer:tool` (`other`, `<= 240` chars) with `shelf: "saved"`.
3. Register the adapter in `cortex/src/ingest/adapters/index.ts` and add a fixture test in `cortex/tests/sessions.test.ts`.
4. Wire a detached `"type": "command"` hook via `router/plugin/hooks/ingest-detach.js <agent>` (never `"prompt"` or `"agent"` hooks).

---

## 4. Registering Any New MCP in `astral-router` (3-Step Recipe)

Because `router/src/router.ts` uses manifest-driven matching (`packs.json` + `tool-manifest.json`), **zero edits to `router.ts` are required** when adding a new MCP:

1. **Register in `mcps/manifests/mcp-registry.json`:** Add the server entry (`id`, `repoPath`, `entry`, `args`, `runtime`, `transport`).
2. **Reconcile & Sync:** Run `bun scripts/sync-tools.ts --registry` inside `router/` (this reconciles `packs.json` and updates `tool-manifest.json` without clobbering offline servers).
3. **Verify:** Call `route_task` with a task matching the server's description or tool names — `astral-router` automatically surfaces the server with its `call_bundled_tool(server: "<id>", tool: ..., args: ...)` hint.
