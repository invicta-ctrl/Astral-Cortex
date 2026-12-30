---
system_readme: true
zone: system
shelf: saved
mutation_policy: hitl-proposal
index: false
---
# Cortex Cloud Worker
## For Humans
- Cloudflare Worker + D1 edge sync receiver for remote read-only search and authenticated MCP access.
- Never commit `.dev.vars`, API tokens, or live D1 exports here.

## For Astral System
- Cloud edge surface paired with `cortex sync-cloud`; deploys via Cloudflare Builds.
- Enforce fail-closed auth and daily D1 write limits on all sync endpoints.
