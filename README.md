# Astral Cortex

Clean-room, local-first, cryptographic living-files memory engine for the **Astral Ecosystem**, implementing [Astral Contracts v1.2.0](https://github.com/invicta-ctrl/Astral-Contracts).

## How Astral Cortex Fits Into the Astral Ecosystem

```text
   +---------------------------------------------------------------+
   |  Astral MCPs (invicta-ctrl/Astral-MCPs)                       |
   |  - Indexed catalog, registry manifest & launch/health control |
   +--------+------------------------+--------------------+--------+
            |                        |                    |
            v                        v                    v
   +-----------------+    +---------------------+   +--------------------+
   | Astral Router   |--->| Astral Cortex       |   | Astral Bridge      |
   | (skills + proxy)|    | (this repo: ledger, |   | (PRIVATE PC mesh)  |
   +-----------------+    |  FTS5, Folios, IPC) |   +--------------------+
                          +----------+----------+
                                     | governed by Astral-Contracts (v1.2.0)
                                     | Desktop: cortex ipc (stdio, 0 TCP ports)
                                     v
                          +---------------------+
                          | Memoria (PWA/Worker |
                          | + 3D Neural Spine)  |
                          +---------------------+
```

## Core Capabilities
- **Cryptographic Ledger (`src/ledger/`):** Append-only 3-way authorship-partitioned NDJSON (`engrams_self.ndjson`, `engrams_ai.ndjson`, `engrams_other.ndjson`), ULID `eng_*` IDs, salted SHA-256 hash chains, immutable `version_of`, local cryptographic redaction without breaking chain integrity, and Windows DPAPI / AES-256-GCM at-rest hooks.
- **Two Shelves (`kept` vs. `saved`):**
  - **`kept` (Scenario A — `cortex_save_research`):** Explicit notes, *"research & save"* captures, and Living Folios shown in Memoria's 3D Brainstem.
  - **`saved` (Scenario B — `cortex_ingest_session` / `cortex ingest-hook`):** Idempotently auto-ingested conversations—searchable across all AI tools in milliseconds without cluttering Memoria's 3D graph.
- **Zero-AI Multi-Layer Index (`src/index/`):** Built-in `node:sqlite` FTS5 BM25 (`title` 5x, `self` 1.3x, `kept` 1.15x), chronological B-tree, typed `synapses` graph, and pluggable local embedding hooks—works 100% locally in `<200 ms` when `ASTRAL_ROUTER_MODE=off`.
- **Living Folios (`src/folio/`) & Offline Proofs (`src/proofs/`):** Closed-vocabulary intent taxonomy, mandatory inline `[^eng_...]` citations, strict `self`/`ai` section segregation, deterministic `stale` flagging, and SHA-256 Merkle + OpenTimestamps (`.ots`) proofs with zero content upload.
- **Universal MCP & Owner Desktop IPC (`src/mcp/`, `src/ipc/`):** Stdio MCP server + `cortex://` resources (`<2s` SLA for `mcpfs`), fail-closed `reading_off`/`writing_off` kill switches, `agent_audit` logging, and owner-only `cortex ipc` (`proposal_approve` / `proposal_reject`, zero TCP ports).

## Quickstart
```bash
npm ci
npm test
node dist/src/cli.js status
```

See [SECURITY.md](SECURITY.md) for security boundaries and reporting.
