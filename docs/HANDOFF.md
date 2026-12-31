# Handoff

## 2026-12-31, 15:40 (Asia/Manila): Claude Code goes on from here

Newest section: it wins over the ones below. The owner, 15:34: "Stop all work and update handoff files. Claude code will continue instead". Nothing of the session that stopped is running. This file is on `docs/handoff-2026-12-31`, which is pull request 9's branch with this section added. Private details are in `ai-sessions/handoffs/` beside the repositories.

### Live and installed

- **`main` is `0d2e2c2`.** It has no guard, no cards and no importer window. Nothing was merged, deployed, or run on live records or the live database in this stretch.
- **Astral Brain runs an installed copy** of `feat/brain-ipc-pages` `bf9b4d8` (`build-20261231033129777`, both starts), put in on 2026-12-31 at 11:31.
- The main checkout stands on `feat/backend-gaps-provenance` `0f9dfd4` and belongs to another writer. Do not edit or build there.

### Branches

Local unless it says pushed. **Before any push:** older local commits carry a private address as author. Give them the noreply address first, or put the change on a pushed branch as one commit, as pull request 9 did. Do not change this repository's shared git settings.

| Branch, worktree | Commit | State |
|---|---|---|
| Pull request 9, `fix/cloud-mirror-guard` (pushed) | `446951c`, the same files as `c62d80d` in `worktrees/leak-guard` | Draft, checks green, a separate reviewer said "GO". **Waits for the owner's yes** |
| `feat/cards-and-access`, `worktrees/cards` | `8ecfc24` | Complete. 187 Node and 25 Worker tests pass; the reviewer (Opus) said "GO" on this commit. Built on pull request 9 |
| `feat/import-notes`, `worktrees/import` (its branch before the next row) | `bb8a63c` | The importer's reading part, with the cards. The last full run had one failing test, a test that imported as private by default; it was put right and its file and `import.test` pass (23). The full run was not repeated. Not reviewed |
| `feat/import-window`, `worktrees/import` | `96af749`, marked WIP | `feat/import-notes` joined with `feat/brain-ipc-pages`. Typecheck clean. **Tests not run after the last edit.** In the run before it `brain-ipc.test` failed, because main's older `ipc_graph_nodes_page`, `ipc_read_engram` and `ipc_search` answered first; they were then taken out of `src/ipc/server.ts`. Run everything first |
| `feat/brain-ipc-pages`, `worktrees/brain-pages` | `bf9b4d8` | Reviewed and installed |

Every worktree named here is clean. `feat/self-learning` and the main checkout have changes of others.

### Next, in this order

1. **Cards and private notes.** Memoria's side is its pull request 64. The rule, one line each: imported chats and notes and anything over 64 KB stay, one card goes for each; a note that is private, a person's or redacted closes its card, and closes an older open copy of the same words too. When a run would take back more than ten things it stops and asks; what was redacted goes in any case, and private copies if there are ten or fewer. **Not built:** sending the cards to Memoria. `buildCards` in `src/sync/cards.ts` makes them; Astral Brain's owner start has to hand them over.
2. **The importer.** `ingestOfficialExport` reads .zip, .rar, .json, .html, .md and .txt from ChatGPT, Claude, Gemini, Grok, DeepSeek, Perplexity and Google Takeout, with a dry run of counts, one tag a batch, `unimport`, and a stopped run that goes on. Planned and not written:
   - A start of its own, `src/ipc-import.ts`: one JSON request in, progress lines out, a receipt at the end; preview, import and undo. Closing its input stops it between two conversations. It needs an `onProgress` and a `signal` in `IngestExportOptions`, and a pause between conversations, since the loop never lets go today.
   - `scripts/install-read-only.mjs` copies no packages. This start needs `yauzl`, `pend` and `node-unrar-js` (and what they need). The owner start must go on loading the importer only when asked (`engine.ingest`).
   - Entries over 50 MB are turned away today; a large ChatGPT export may be more.
   - **Records are private unless asked otherwise, and then no card goes.** The owner's rule wants cards for imports, so the window should ask, with cards as its first choice.
   - The window itself, in Astral Brain, with the path checked in Rust.
3. **Pull request 9 and going live.** Each step needs the owner's explicit yes. The order is in `ai-sessions/handoffs/cortex-cloud-guard.md` and "Going live" below: merge (assistants lose cloud access here), dry run from another folder and read its lists, build the live `dist`, add the `grants` table (**the switch**), sync, connect the assistants again. **Before anything, look whether the cloud sync runs now, and from which `dist`.** Never send from the old build.
4. **Tags, topic names and data.** A plan first. `clean-keys --apply`, backfills and anything else on live records need the owner's yes.

### The owner's rules that hold

- Private notes go up only when all three are true: the key filter is **live**, the PC's sync-queue fix has passed review, and access can be ended app by app. The last two are built and reviewed. So `PRIVATE_STAYS` stays `true` until pull request 9 is live and the owner says so.
- Never sent: keys, passwords, tokens, redacted records, raw logs of tool calls.
- No tag, release, installer, rewrite of history, new package or change of GitHub's settings without his yes.
- One writer; a separate reviewer reads each finished slice. This repository is public: no keys, note contents, addresses or personal paths.

### Not tried

- Cards, `clean-keys` and the importer on real records. The Worker of this branch on Cloudflare.
- Known and small: an imported chat that `clean-keys` replaced before `8ecfc24`, and that was marked private only afterwards, would count as open. `clean-keys --apply` has never been run on real records.

### Build and test

In a worktree without packages of its own: `node ../../node_modules/typescript/bin/tsc`, then `node --test --test-concurrency=4 dist/tests/*.test.js`, and `bun test ./worker/worker.test.ts` for the Worker, about 45 seconds in all. Close programs that load the PC first: some tests measure time.

## Cloud mirror guard (branch `fix/cloud-leak-guard`, 2026-12-30)

Local commits, not pushed, not in `main`. **The old code still syncs:** since the afternoon of 2026-12-30 `astral-watchdog.mjs` (in `mcps`) runs `ingest-watch` and `sync-cloud` from the live `dist` every 15 minutes, so the disabled ingest task stops nothing. The join with the new `main`, and a go-live order that allows for the watchdog, are in `ai-sessions/handoffs/cortex-cloud-guard.md`; where that file and "Going live" below differ, that file is newer.

**The rule:** keys, tokens and passwords are neither saved nor sent. Records marked private stay for now (`PRIVATE_STAYS` in `src/sync/outbound.ts`): the owner said on 2026-12-30 that they may go, the newer mission says never, and he is being asked. A private copy already in the cloud, and a folio resting on one or quoting it, is listed in `to_withdraw` and blanked like a redacted one: after the dry run, and with `--allow-withdraw` when more than ten. The PC's own record is untouched. The PC tells the Worker whether a record is private, and the Worker refuses one that is, or that does not say: **an old PC build sends nothing to the new Worker.** Records by others, people records (people words in tags, folder or front matter) and redacted records stay on the PC. Anything unknown or missing is refused. One record by others does go: the card of a heavy file (tag `layer:artifact`, and only the card's own fields), so that the cloud holds the index and never the file. It is in `src/sync/outbound.ts` (who and what) and `src/secrets.ts` (keys). Others and people are one line each to change.

**Keys** are replaced by a mark that keeps none of them, in everything saved (records, tags, proposals, folios, pulled notes), everything `sync-cloud` sends, and everything the Worker takes or gives. What may be a key and cannot be told is not sent and is listed as `unsure_keys`; the answers to the app (IPC) and to assistants on this PC (MCP) say `may hold a key` in its place. Records saved earlier are cleaned only by `cortex clean-keys` (see `docs/LIGHT-AND-HEAVY.md`).

**Who can read the mirror:** each connected app has its own grant. `/mcp` takes only a grant's access token; the long-lived token is for the PC's sync and for `cortex grants` (list, revoke one, revoke all). Thirty days without use end a grant.

**Titles:** a turn of a session is sent under a title made from its own words. A title that a build of `feat/backend-gaps-provenance` (`0f9dfd4`) wrote for a later turn, from the first turn's words, stays in the ledger and index of this PC and is shown there; it is not sent.

**An index written by that build** keeps its lookup rows in `engram_shingles`. The first opening by this code drops that table, once, while saves wait for the ledger's lock: measured 5.5 s for 16 million rows. Only a table of exactly that build's form is dropped. `cortex maintain --compact` gives the freed disk back and holds up saves while it does.

**What a sync does**

- Folios go as written from their cited lines, not from the file in the vault, and only when every citation is allowed and held there and no line repeats a refused record.
- Only `sessions-index.json` and `project-activity.md` are sent and served. The Worker removes every other digest at the first sync under the rule.
- A note saved through the cloud is pulled only with its author. An old Worker does not say it: the note waits there, counted in `waiting_for_worker`.
- Blanked at once: a cloud copy of a record that is redacted or another's, and a folio resting on one. A person match, a damaged record or a doubtful key only stops being sent; what the cloud holds of it is listed in `held_in_cloud`.
- `--dry-run` lists `to_withdraw`, `held_in_cloud`, `unsure_keys` and `digests_removed` on screen and only reads from the Worker.
- **`--allow-withdraw`** is needed when the dry run's `to_withdraw` and `digests_removed` together are more than ten: without it the run sends nothing.
- Nothing new goes to a Worker that does not say it applies the rule.

## Going live

**The `grants` table is the switch.** A Worker without it refuses every push and acknowledgement, and every assistant (they can neither read, save nor propose): nothing in the cloud changes. `/api/grants` answers `NOT_SET_UP`; any other database error is a 503. It also takes no push from a PC build without the guard. So merging and deploying change no data, and adding the table (step 2 below) is what lets the next guarded sync send and withdraw: read a dry run before adding it, not after.

The ingest task stays disabled until step 8. Never run `sync-cloud` from the old `dist`. `cortex mcp` never pushes, so it needs no restart. Database commands are run in `worker/`, signed in to the owner's Cloudflare account.

| # | Step | Who, after the owner's yes | Check | Back out |
|---|---|---|---|---|
| 1 | Merge this branch into `main`, locally. | Lead | All tests pass on `main`. | Return `main` to where it was. |
| 2 | Add the grants table: `npx wrangler d1 execute astral-cortex-db --remote --file schema.sql` (adds only what is missing). | Owner | `--command "SELECT COUNT(*) FROM grants"` answers 0. | Nothing to undo: the old Worker does not use it. |
| 3 | Push `main`. **This also deploys the Worker** (Cloudflare builds every push that touches `worker/`). | Lead | Step 5 shows `worker_ready` true, which the PC reads from `/api/sync/state`. | See "Backing out the Worker". |
| 4 | Copy `dist` aside, then `npm run build` in the main checkout. | Lead | The build ends without errors. | Put the copy back; keep the task off. |
| 5 | `node dist/src/cli.js sync-cloud --dry-run` | Owner, in his own terminal: it lists record IDs | `worker_ready` true; read the lists. If `worker_ready` is false, stop. | Nothing to undo: it only reads. |
| 6 | `node dist/src/cli.js sync-cloud`, with `--allow-withdraw` if step 5 calls for it. **Removes the unlisted digests** and replaces the other two. | Owner | `ok` true, `withdrawn` as in step 5; the database holds two digests. | See "Backing out a sync". |
| 7 | Connect each assistant again: the old tokens no longer work. | Owner | `node dist/src/cli.js grants` lists each. | `grants revoke <id>`. |
| 8 | Enable the ingest task. | Lead | Its next run ends cleanly. | Disable it. |

**What stops working:** every assistant already connected must be approved again, and anything that sent the long-lived token to `/mcp` is refused. Nothing on the PC was found to do that; another device set up that way would.

### Backing out a sync (step 6 or later)

Do not restore the database for this: that brings withdrawn copies and removed digests back, undoes later grants and revocations, and drops notes saved since.

1. Keep the ingest task off.
2. Pause arrivals from this PC (PowerShell or Git Bash): `echo '{"jsonrpc":"2.0","id":1,"method":"toggle_reading_off","params":{"writing_off":true}}' | node dist/src/cli.js ipc` and look for `"writing_off":true`. The next sync carries it to the cloud.
3. Put right what was wrong (the record, or the rule and `npm run build`).
4. `node dist/src/cli.js sync-cloud`: it sends again, from this PC, every kept record and the newest 300 saved ones whose cloud copy differs (a blanked copy does), and the two digests. **Limit:** a blanked saved copy older than the newest 300 is not sent again by today's code.
5. Turn writing back on with `"writing_off":false` and sync once more.

**Last resort only:** D1 Time Travel (7 days on the free plan), with everything it brings back and drops as above. Revoke all grants afterwards.

### Backing out the Worker without reopening arrivals

The old Worker stores whatever it is sent, takes the long-lived token on `/mcp`, and knows no grants. Prefer a fix that goes forward. If the old version must come back:

1. Keep the ingest task off.
2. Close writing and reading in the database:
   `npx wrangler d1 execute astral-cortex-db --remote --command "INSERT INTO settings (key, value) VALUES ('writing_off','true'),('reading_off','true') ON CONFLICT(key) DO UPDATE SET value='true'"`
3. Check: `--command "SELECT key, value FROM settings WHERE key IN ('writing_off','reading_off')"` shows both `true`.
4. `npx wrangler rollback`. Try a save and a search from an assistant: they answer `WRITING_OFF` and `READING_OFF`.
5. Open them again (`'false'`) only when a guarded Worker is live.

## Joining other branches

- `feat/brain-ipc` has merged an earlier tip of this branch; what came after conflicts only in this file (keep both sections).
- `feat/self-learning`: this file conflicts (keep both sections), and one line of `src/index/sqlite.ts`: keep `guardPaths(dbPath)` and then the `mkdirSync` that skips `:memory:`. Put `import "./setup.js";` first in each test file added here. Its `src/math/exclusion.ts` keeps private records back: do not add it to `refusalOf`.

## Limits

- Titles and text are not searched for people's names. A note of the owner's own that mentions someone still syncs.
- **The key finder is not a guarantee.** It knows makers' shapes and a value beside a word such as "key" or "password".
  A key with neither, split, encoded, or inside a picture or a file it does not read, can still be saved and sent.
- A torn last line is one with no line end that does not parse. A finished line that cannot be read still stops the ledger.
- The write lock of a running program is never taken, whatever the clock says. If a crash leaves a lock whose number another program now has, writes fail and name the file to delete.
- The key rule knows shapes: a key with no shape and no label is not seen; a seed phrase only when it is labelled.
- The audit of 2026-12-30 is answered in this branch: more ways of naming a key, artifact files and records over 64 KB stay (only a card leaves), `clean-keys` cleans titles, tags and folders, and a partition is rewritten under the lock and by rename. Copies of heavy text the cloud already holds stop being updated and are listed in `held_in_cloud`; they are not blanked.
- A quote of fewer than five words, or reworded, is not seen; the Worker compares a folio only with rows refused in the same push.
- `worker/with-pc.test.ts` runs the PC against the old and new Worker; CI does not run it.
- Nothing has been removed from the cloud; step 6 is the first that does.
