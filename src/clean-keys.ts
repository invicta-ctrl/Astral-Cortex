// `cortex clean-keys`: records saved before keys were taken out on the way in. Without --apply it only counts.
// With it, each gets a cleaned copy (`version_of` the old one) and the old one is redacted, which wipes its text, takes
// keys out of its title, tags and folder, and keeps the hash chain whole. A partition is done in one step, so that other
// programs can go on saving. Take a backup first; the backup still holds the keys. Run it only when every build that
// checks this ledger knows a cleaned header: an older one reports it broken.
import type { CortexEngine } from "./engine.js";
import { removeSecrets } from "./secrets.js";

export function cleanKeys(engine: CortexEngine, apply: boolean) {
  const records = engine.ledger.readAll();
  let inHeads = 0;
  let mayHold = 0;
  const held: string[] = [];
  const headsOnly: string[] = [];
  for (const e of records) {
    const heads = [e.title, ...e.tags, e.project_slug ?? "", e.source_app ?? "", e.source_conversation_id ?? ""].map((text) => removeSecrets(text));
    const body = removeSecrets(e.content ?? "");
    const inHead = heads.some((found) => found.removed.length);
    if (inHead) inHeads++;
    if (inHead || body.removed.length) (e.redacted ? headsOnly : held).push(e.engram_id);
    // Those the rule cannot tell are left as they are: the owner looks at them.
    if (!e.redacted && [...heads, body].some((found) => found.unsure.length)) mayHold++;
  }
  let cleaned = 0;
  let wiped: boolean | null = null;
  if (apply) {
    const mended = engine.finishCleaning();
    if (held.length + headsOnly.length) cleaned = engine.replaceCleaned(new Set([...held, ...headsOnly]));
    if (cleaned || mended) wiped = engine.index.wipeDeleted();
  }
  return { records: records.length, with_keys: held.length, in_titles_or_tags: inHeads, may_hold: mayHold, cleaned, index_wiped: wiped, ids: held };
}
