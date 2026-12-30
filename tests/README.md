---
system_readme: true
zone: system
shelf: saved
mutation_policy: hitl-proposal
index: false
---
# Cortex Test Suite
## For Humans
- Automated Node test suite validating ledger hash chains, unpacker safety, ONNX subprocesses, self-learning, and reorg-guard.
- Tests must run strictly inside ephemeral OS temp directories and never touch live Vault or ledger data.

## For Astral System
- Executed via `npm test`; uses synthetic fixtures only with zero network dependency.
- Guard every security, schema, and epistemic boundary with deterministic regression tests.
