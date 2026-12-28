# Astral Cortex Governance (`AGENTS.md`)

**Repository Root:** `D:\Documents\Projects\Astral\cortex\`  
**Remote:** `https://github.com/invicta-ctrl/Astral-Cortex`

## Strict 1-Active-Worktree Policy
1. At most **1 active secondary worktree** may exist under `cortex/worktrees/` at any time.
2. On branch merge or task completion, record the commit SHA in `..\mcps\ARCHIVE-INDEX.md`, run `git worktree remove <path>` and `git worktree prune`, and verify `git worktree list` shows strictly `main`.

## Boundaries & Security
- Conforms strictly to frozen `..\contracts\CORTEX_CONTRACT.md` (`v1.2.0`).
- Runtime data stays strictly outside Git. The records live in the folder the owner chose (`cortex home`; default `%LOCALAPPDATA%\Astral\Cortex\`), which may be inside the vault. The SQLite index always stays in `%LOCALAPPDATA%\Astral\Cortex\index\`.
- Desktop IPC (`cortex ipc`) runs strictly over local child-process `stdio` JSON-RPC 2.0 (zero open localhost TCP ports).
- Use `folio` everywhere; never use forbidden legacy tool names in paths, filenames, or shell commands.
