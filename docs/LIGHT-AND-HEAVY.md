# What goes to the cloud: light and heavy

Proposal of 2026-12-30. **Decided:** light means records by the owner and by AI with their full text up to 64 KB; a larger one goes as an index entry. Records by others and people records stay until the owner says otherwise. Keys never go. **None of the light set below is built:** `sync-cloud` still sends the kept shelf and only the newest 300 saved records, cut to 800 bytes.

## Sizes (this PC, rounded)

| | Records | Text |
|---|---|---|
| Owner and AI (the light set as decided) | 18,000 | 53 MB; 10 records over 64 KB |
| The same without noise (below) | 9,000 | 10 MB |
| By others: one-line tool-call summaries. Proposed: leave on the PC | 65,000 | 7 MB |

**Index entry** (over 64 KB): title, date, group, tags, links, the first 2 KB, and where the file lies on the PC. **With the PC off** a phone or assistant sees light records in full and, for a heavy one, the entry and "the full file is on your PC".

**Changes and deletions.** A record never changes; a new version is a new record. A redacted one is blanked in the cloud by the next sync, under the limit of ten a run. A key taken out changes the record's hash, so the cleaned copy replaces the old one.

## Growth and the free limits

Free D1: 500 MB a database, 100,000 row writes a day, 2 MB a row, 7 days of Time Travel. The cloud holds only what the newest-300 window has passed over since syncing began, not the history.

The light set as decided is about 150 MB with its indexes and grows by several MB a day: **the 500 MB cap in two to three months.** The first upload is over 100,000 row writes, more than one day's free allowance.

**Proposed to leave on the PC** (nothing is deleted anywhere):

1. Harness text inside a record (reminders, notices, command wrappers): cut it out of what is sent. It is most of the bytes.
2. Exact repeats of a record already sent: a quarter to a third of the records.
3. Subagent runs: a third to a half of new records. The summary the main session writes stays.

That leaves about 400 new records and 0.6 MB of text a day, so the free cap is about a year away.

**Warning (proposed, not built).** The Worker would return the database size with `/api/sync/state`; `sync-cloud` would print a warning from 300 MB (60%) and stop sending new records at 450 MB, still blanking what must go.

## Heavy files from away (not now)

1. The phone asks the Worker for a heavy record; the Worker notes the request under that grant.
2. The PC, which only ever calls out, picks requests up on its next call (or holds one outbound WebSocket to a Durable Object, for seconds instead of minutes).
3. The PC checks the request against the key rule and uploads the file to R2 with an expiry of an hour.
4. The phone downloads it through the Worker with its grant; no port on the PC is opened and no address of it is known to anyone.
5. It needs: an R2 bucket, a request table, the PC switched on, and the owner's yes for each of the first two.

## A lost phone or a leaked sign-in

It reads the whole mirror and can add notes until it is ended. `cortex grants` lists every connected app; `cortex grants revoke <id>` or `--all` ends it at once. The long-lived token no longer opens `/mcp`; it still syncs and manages grants, so it stays on the PC. If it leaks, change it in the Worker and on the PC: that ends every grant too.

## Cleaning records already saved with a key (needs the owner's yes)

Take the ingest task off first. The owner runs these in his own terminal; steps 2 and 5 list record IDs on that screen.

1. **Backup:** `cortex export "<folder outside every synced folder>"`. It holds the keys: delete it after step 5.
2. **Count:** `cortex clean-keys`. Note `records`, `with_keys` and `ids`. `may_hold` counts records the rule cannot tell: they are left as they are, to be looked at. `in_titles_or_tags` counts those with a key in the title, tags or folder, which are cleaned too.
3. **Change the keys** with the services that issued them. Cleaning a copy does not make a used key safe.
4. **Apply:** `cortex clean-keys --apply`. Each gets a cleaned copy and the old record is redacted. If it answers `index_wiped: false`, another program had the index open and the old text may still be in that file: run it again with them closed. Do it only once every build that checks this ledger (the live `dist` and other checkouts) has this branch: a cleaned header is sealed in a way an older build reports as a broken chain.
5. **Check:** `cortex clean-keys` shows `with_keys` 0 and `records` = before + `cleaned`; `cortex verify` says `all_valid`.

**Back out:** `cortex restore "<archive.zip>" "<empty folder>"`, then `cortex home use "<that folder>"`.
Records the rule is unsure of are left alone: the dry run of `sync-cloud` lists them as `unsure_keys`.
