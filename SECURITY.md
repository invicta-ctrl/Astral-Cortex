# Security Policy

## Reporting a Vulnerability
Please report suspected security issues privately via **GitHub Security Advisories** on `invicta-ctrl/Astral-Cortex` rather than opening a public issue.

## Security Guarantees
- Deterministic regex + Shannon entropy secret scrubbing before disk write (`[REDACTED:<TYPE>:<prefix>]`).
- Hard 3-way authorship partitioning (`self | ai | other`) and `self`-scoped Living Folio citation enforcement.
- Fail-closed global kill switches (`reading_off`, `writing_off`) with full `agent_audit` logging.
- The records folder, archives and restores are refused inside a Git repository. A restore checks every file against the archive's manifest, rejects unsafe paths, and writes only into new or empty folders.
- Owner-only proposal approvals (`proposal_approve`, `proposal_reject`) run exclusively over local `cortex ipc` (`stdio` JSON-RPC, zero open TCP ports) and are forbidden in MCP tools.
- All GitHub Actions are pinned to 40-character commit SHAs, run with `contents: read` and `persist-credentials: false`, and are linted with `zizmor`.
