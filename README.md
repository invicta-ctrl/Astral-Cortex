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
- **Learning Without AI (`src/index/learning.ts`, `topics.ts`):** Counting only, no model. *About the same thing:* TF-IDF over the word counts FTS5 already keeps, so the vocabulary is always current. *Used together:* opening two records in one sitting moves their bond 15% of the way to 1, and it fades 2% a day. *Topics:* `cortex topics` groups the newest 500 kept records with NMF when asked. `cortex_graph_neighbors` adds at most five such links, marked `inferred`; they are never written to the ledger. See [Learning](#learning).
- **Living Folios (`src/folio/`) & Offline Proofs (`src/proofs/`):** Closed-vocabulary intent taxonomy, mandatory inline `[^eng_...]` citations, strict `self`/`ai` section segregation, deterministic `stale` flagging, and SHA-256 Merkle + OpenTimestamps (`.ots`) proofs with zero content upload.
- **Universal MCP & Owner Desktop IPC (`src/mcp/`, `src/ipc/`):** Stdio MCP server + `cortex://` resources (`<2s` SLA for `mcpfs`), fail-closed `reading_off`/`writing_off` kill switches, `agent_audit` logging, and owner-only `cortex ipc` (`proposal_approve` / `proposal_reject`, zero TCP ports).

## Quickstart
```bash
npm ci
npm test
node dist/src/cli.js status
```

## Where the records live
Cortex keeps its records in one folder that you choose. The MCP server, the command line and `cortex ipc` all use it.

| Command | What it does |
| --- | --- |
| `cortex home` | Shows the folder, what chose it, and where the search index is |
| `cortex home move "<new folder>"` | Copies the records to a new or empty folder, checks every file, hash chain and count, then switches. The old folder stays |
| `cortex home use "<folder>"` | Switches without moving: to an existing Cortex folder or an empty one |
| `cortex home catch-up "<old folder>"` | Brings over records that a program still open during a move wrote to the old folder. Safe to repeat |
| `cortex export "<archive folder>" [--vault "<vault>"]` | Writes one dated, checked `.zip`: records, proofs, folios, proposals, activity log and switches, plus the whole vault if you name it |
| `cortex restore "<archive.zip>" "<empty folder>"` | Restores the records and rebuilds the index |
| `cortex restore "<archive.zip>" --vault "<empty folder>"` | Restores the vault too, with the Cortex folder back in its place inside it |
| `cortex rebuild-index` | Rebuilds the search index from the records |

(`cortex` here is `node dist/src/cli.js`.)

- The choice is saved in `%LOCALAPPDATA%\Astral\cortex-settings.json`. `ASTRAL_CORTEX_HOME` wins over it when set, and without either the folder is `%LOCALAPPDATA%\Astral\Cortex`.
- The search index stays under `%LOCALAPPDATA%\Astral\Cortex\index`, never in the chosen folder, so that folder can be inside a Markdown vault or a synced folder. The index is rebuildable and never goes into an archive.
- Restart programs that have Cortex open after a move. This version refuses to write to a folder that has been moved away from. An older one keeps writing there, which is what `catch-up` is for.
- If the chosen folder is missing, Cortex stops with a message instead of starting an empty one.
- **Google Drive:** export into a folder that Google Drive for desktop syncs. Only finished archives get the `.zip` name.
- Archives are not encrypted unless the records are. Records written with a `dpapi:` key open only for the Windows account that wrote them, and `export` warns about that.

## Learning
What keeps it small and quiet:

| Part | Limit | Why |
| --- | --- | --- |
| About the same thing | Two shared words or more, a score of 0.25 or more, words on at most 200 records | One shared word is chance, and common words say nothing |
| Used together | Shown from the second time, 12 bonds a record, forgotten below 0.05 | One visit is not a habit, and the table cannot outgrow the records |
| Topics | Newest 500 kept records, 400 words, 12 topics, three records or more each | Bounded work, nothing stored, the same answer every time |

- Fading is worked out when a bond is read, so there is no daily job.
- Only opening a record (`cortex_get_engram`) teaches. Being listed in a search does not, or whatever is found often would be tied to everything.
- `writing_off` stops learning and `reading_off` stops reading what was learned. Private and redacted records are never linked, and a redaction deletes the record's bonds.
- Bonds are part of a move, an archive and a restore, because they cannot be worked out again.

## Session Adapters & Zero-Token Ingestion
- `cortex ingest-watch [--source claude|gemini|antigravity|all] [--once] [--dry-run]` — incremental zero-LLM sweep for Claude Code, Gemini CLI, and Antigravity transcripts onto `shelf: "saved"` (never flips human Living Folios to `stale`).
- `cortex digest [--out <dir>]` — generates deterministic `< 2 KB` Markdown/JSON rollups (`sessions-index.json`, `project-activity.md`, `tool-friction.md`).
- See [docs/SESSION-ADAPTERS.md](docs/SESSION-ADAPTERS.md) for the `SessionAdapter` contract, 3-layer tag taxonomy, and the Codex (`v1.3.0`) + future-agent blueprints.

See [SECURITY.md](SECURITY.md) for security boundaries and reporting.
