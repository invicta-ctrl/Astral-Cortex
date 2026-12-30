---
system_readme: true
zone: system
shelf: saved
mutation_policy: hitl-proposal
index: false
---
# Cortex Source
## For Humans
- TypeScript implementation of the partitioned ledger, SQLite FTS5/int8 index, streaming unpacker, ONNX jobs, and reorg-guard.
- Do not store runtime databases, models, or session logs inside `src/`.

## For Astral System
- Compiled to `dist/` via `npm run build`; enforces 0% GPU CPU-only subprocess ONNX and 4-wall separation.
- Every change must pass `npm run typecheck && npm test` with zero public-repo leak findings.
