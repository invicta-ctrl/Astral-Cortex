import { cleanedInto } from "../ledger/store.js";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { CortexEngine } from "../engine.js";
import { renderFolioMarkdown } from "../folio/folio.js";
import { CortexIndex } from "../index/sqlite.js";
import { defaultAiSessionsDir } from "../ingest/adapters/index.js";
import { recordDigests } from "../ingest/digest.js";
import { deriveDisplayTitleForEngram } from "../ingest/titles.js";
import { removeSecrets, withoutSecrets } from "../secrets.js";
import type { Engram } from "../types.js";
import { DIGEST_NAMES, RULE, aboutPeople, goesAtOnce, heavy, heldBy, isCard, quoted, refusalOf, toWire, withdrawal, type Refusal } from "./outbound.js";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

function parseEnvFile(filePath: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(filePath)) return out;
  for (const line of readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !line.trim().startsWith("#")) out[m[1]!] = m[2]!.replace(/^["']|["']$/g, "");
  }
  return out;
}

export interface CloudSyncOptions {
  baseUrl?: string;
  token?: string;
  dryRun?: boolean;
  savedLimit?: number;
  aiSessionsDir?: string;
  fetchImpl?: typeof fetch;
  /** Blank more than a few cloud copies in one run. */
  allowWithdraw?: boolean;
}

export interface CloudSyncReport {
  ok: boolean;
  dry_run: boolean;
  /** Set when this run held something back: the reason, in words. */
  paused?: string;
  pulled_from_cloud: number;
  pushed: { engrams: number; folios: number; digests: number };
  pending_push: { engrams: number; folios: number; digests: number };
  /** What was held back, as counts only. */
  refused: Record<Refusal | "folios" | "digests", number>;
  /** Cloud copies blanked by this run; in a dry run, how many would be. */
  withdrawn: number;
  /** Which those are, and why. Records and folios, by ID. */
  to_withdraw: Named[];
  /** In the cloud and no longer sent, but left as it is for the owner to decide: a person match, or a damaged record. */
  /** Folios over 64 KB: they stay. */
  heavy_folios: string[];
  held_in_cloud: Named[];
  /** Digests in the cloud that are not on the list: the Worker removes them at the next full sync. */
  digests_removed: string[];
  /** Records kept here because they may hold a key: listed for the owner, on this PC only. */
  unsure_keys: string[];
  /** Notes saved through the cloud whose author an old Worker does not say. They stay there until it is updated. */
  waiting_for_worker: number;
  /** Whether the Worker applies the rule. Until it does, nothing new is sent to it. */
  worker_ready: boolean;
}

type Named = { id: string; reason: string };
/** More than this many blanked or removed in one run needs `allowWithdraw`: a mistake in the rule must not erase the mirror. */
const WITHDRAW_AT_ONCE = 10;

const RELATED = 3;

/** The Worker wrote all it may today. */
class DailyLimit extends Error {}

type Held = { why: Refusal; atOnce: boolean };

/**
 * A turn's stored title can hold the words of its session's first turn (an older build stored it so), and that turn may
 * be private or redacted. A turn is sent under a title made here from its own words.
 */
const ownTitle = (e: Engram): Engram =>
  e.idempotency_key?.startsWith("session:") ? { ...e, title: withoutSecrets(deriveDisplayTitleForEngram({ ...e, title: "" })) } : e;

/** The ledger and the index must both let a record go. */
function judge(e: Engram, mark: object | undefined): Refusal | null {
  return refusalOf(e) ?? (mark ? refusalOf({ ...e, ...mark }) : null);
}

/** Changes when the ledger files that can hold an allowed record do. */
function ledgerStamp(engine: CortexEngine): string {
  return (["self", "ai"] as const).map((role) => {
    const file = engine.ledger.partitionPath(role);
    if (!existsSync(file)) return "";
    const { mtimeMs, size } = statSync(file);
    return `${mtimeMs}:${size}`;
  }).join();
}

/**
 * Every folio with what stands against it, or null: each record it cites must be allowed, and no line may repeat a
 * refused record unless the cited records hold those very words. Written from the cited lines, never from the file edited
 * on disk. `atOnce`: it rests on a private, redacted or another's record.
 */
function judgeFolios(engine: CortexEngine, allowed: Map<string, Engram>, refused: Map<string, Held>, refusedRecords: Engram[], moved: ReadonlyMap<string, string>) {
  // A record that `clean-keys` replaced counts as its cleaned copy, in citations and in the words quoted.
  const current = (id: string) => moved.get(id) ?? id;
  const texts: Array<{ text: string; written: string; folio: number }> = [];
  const folios = engine.index.listFolios().map((f, n) => {
    const slug = f.project_slug ?? f.folio_id;
    const markdown = renderFolioMarkdown(f).replace(/eng_\w+/g, current);
    const cited = [...new Set([...f.linked_engram_ids.map(current), ...(markdown.match(/eng_\w+/g) ?? [])])];
    const bad = cited.filter((id) => !allowed.has(id));
    const worst = bad.find((id) => refused.get(id)?.atOnce) ?? bad[0];
    const doubt = [f.title, ...f.sections.flatMap((s) => [s.heading, ...s.lines.map((l) => l.text)])].some((text) => removeSecrets(text).unsure.length);
    const why: string | null = doubt ? "unsure" : !cited.length ? "uncited" : worst ? refused.get(worst)?.why ?? "unknown" : heavy(markdown) ? "heavy" : aboutPeople(slug) ? "person" : null;
    const lines = f.sections.flatMap((s) => [
      { text: s.heading, from: [] as string[] },
      ...s.lines.map((l) => ({ text: l.text.replace(/\[\^eng_\w+\]/g, ""), from: l.citations })),
    ]);
    for (const { text, from } of [{ text: f.title, from: cited }, ...lines]) {
      const own = from.flatMap((id) => [allowed.get(current(id))?.title ?? "", allowed.get(current(id))?.content ?? ""]);
      if (!heldBy(withoutSecrets(text), own)) texts.push({ text, written: f.updated_at, folio: n });
    }
    return {
      why, atOnce: Boolean(worst && refused.get(worst)?.atOnce), cited,
      wire: withoutSecrets({ project_slug: slug, title: f.title, status: f.status, markdown, sha256: sha256(withoutSecrets(`${slug}\n${f.title}\n${f.status}\n${markdown}`)) }),
    };
  });
  if (!texts.length) return folios;
  for (const atOnce of [true, false]) {
    const sources = refusedRecords.filter((e) => refused.get(e.engram_id)!.atOnce === atOnce && !moved.has(e.engram_id)).map((e) => ({ text: `${e.title}\n${e.content ?? ""}`, created_at: e.created_at }));
    for (const i of quoted(texts, sources)) {
      const folio = folios[texts[i]!.folio]!;
      if (!folio.why || (atOnce && !folio.atOnce)) folio.why = "quotes";
      folio.atOnce ||= atOnce;
    }
  }
  return folios;
}

type CloudAt = Pick<CloudSyncOptions, "baseUrl" | "token" | "aiSessionsDir" | "fetchImpl">;

/** Where the cloud is and the key to it, from the options, the environment or the state folder's file. */
function cloudAt(opts: CloudAt) {
  const envCfg = parseEnvFile(join(resolve(opts.aiSessionsDir ?? defaultAiSessionsDir()), "state", "watchdog.env"));
  const baseUrl = (opts.baseUrl ?? process.env.ASTRAL_CORTEX_CLOUD_URL ?? envCfg.ASTRAL_CORTEX_CLOUD_URL ?? "").replace(/\/+$/, "");
  const token = opts.token ?? process.env.ASTRAL_CORTEX_TOKEN ?? envCfg.ASTRAL_CORTEX_TOKEN ?? "";
  if (!baseUrl) throw new Error("ASTRAL_CORTEX_CLOUD_URL is missing (set env or ai-sessions/state/watchdog.env).");
  if (token.length < 32) throw new Error("ASTRAL_CORTEX_TOKEN is missing or shorter than 32 chars (set env or ai-sessions/state/watchdog.env).");
  return { baseUrl, token };
}

/** `cortex grants`: the apps and devices that may read the cloud mirror, and ending one or all of them. */
export async function cloudGrants(args: string[], opts: CloudAt = {}): Promise<unknown> {
  const [verb, which] = args;
  if (verb !== undefined && !(verb === "revoke" && which && (which === "--all" || !which.startsWith("-")))) {
    throw new Error("Usage: cortex grants | cortex grants revoke <id> | cortex grants revoke --all");
  }
  const { baseUrl, token } = cloudAt(opts);
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const response = await (opts.fetchImpl ?? fetch)(`${baseUrl}/api/grants${verb ? "/revoke" : ""}`, {
    headers,
    signal: AbortSignal.timeout(15_000),
    ...(verb ? { method: "POST", body: JSON.stringify(which === "--all" ? { all: true } : { id: which }) } : {}),
  });
  if (!response.ok) throw new Error(`grants failed HTTP ${response.status}`);
  return response.json();
}

/**
 * Which of the synced records belong together, and what the kept ones are about, worked out here so that the Worker only
 * has to read one row each. The index given holds only records that may leave.
 */
function learnedFrom(index: CortexIndex, synced: string[]) {
  const there = new Set(synced);
  const related: Record<string, string[]> = {};
  for (const id of synced) {
    const found = index.getNeighbors(id).map((edge) => (edge.source_id === id ? edge.target_id : edge.source_id)).filter((other) => there.has(other));
    if (found.length) related[id] = [...new Set(found)].slice(0, RELATED);
  }
  const topics = index.topics()
    .map(({ words, engrams }) => ({ words, engrams: engrams.filter((e) => there.has(e.engram_id)) }))
    .filter(({ engrams }) => engrams.length > 1);
  return { related: JSON.stringify(related), topics: JSON.stringify(topics) };
}

/**
 * An index in memory that holds the records that may leave and nothing else, so that no link, topic or count worked out
 * from it can come from a record that stays. Only the records being sent carry their text and links.
 */
function shadowIndex(engine: CortexEngine, allowed: Engram[], synced: Set<string>): CortexIndex {
  const ids = new Set(allowed.map((e) => e.engram_id));
  const shadow = new CortexIndex(":memory:");
  shadow.rebuild(
    allowed.map((e) => {
      const sending = synced.has(e.engram_id);
      const links = sending ? engine.index.getWrittenNeighbors(e.engram_id).filter((l) => l.source_id === e.engram_id && ids.has(l.target_id)) : [];
      return { ...e, content: sending ? e.content : null, synapses: links.map(({ target_id, relation, weight }) => ({ target_id, relation, weight })) };
    }),
    { folios: [], proposals: [], audit: [], settings: {}, bonds: engine.index.listBonds().filter((b) => ids.has(b.a) && ids.has(b.b)) },
  );
  return shadow;
}

/**
 * Bidirectional sync between local Astral Cortex (hash-chained ledger + SQLite + digests)
 * and the always-on Cloudflare Worker (D1).
 *
 * 1. Pulls cloud writes from /api/sync/outbox into the local cryptographic ledger (idempotent).
 * 2. Pushes kept Engrams, Living Folios, <2KB digests, recent scrubbed session summaries, and kill-switch flags.
 *    Only what `outbound.ts` allows leaves; links, topics and counts are worked out from allowed records alone.
 */
export async function syncCortexCloud(engine: CortexEngine, opts: CloudSyncOptions = {}): Promise<CloudSyncReport> {
  const aiSessionsDir = resolve(opts.aiSessionsDir ?? defaultAiSessionsDir());
  const { baseUrl, token } = cloudAt(opts);
  const dryRun = Boolean(opts.dryRun);
  const savedLimit = opts.savedLimit ?? 300;
  const doFetch = opts.fetchImpl ?? fetch;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  // 1. PULL: Cloud outbox -> Local cryptographic ledger
  let pulled = 0;
  const outResp = await doFetch(`${baseUrl}/api/sync/outbox`, { headers, signal: AbortSignal.timeout(15_000) });
  if (!outResp.ok) throw new Error(`sync outbox failed HTTP ${outResp.status}`);
  const { items = [] } = (await outResp.json()) as {
    items: Array<{ id: number; op: string; idempotency_key: string; payload_json: string }>;
  };

  const ackIds: number[] = [];
  let waiting = 0;
  for (const item of items) {
    const p = JSON.parse(item.payload_json) as {
      title: string; content: string; project_slug?: string | null; tags?: string[]; shelf?: "kept" | "saved"; author_role?: unknown;
    };
    // An old Worker does not say who wrote a note. Neither guess: it stays in the cloud until the new one does.
    const author = p.author_role;
    if (author !== "self" && author !== "ai" && author !== "other") {
      waiting++;
      continue;
    }
    if (!dryRun) {
      engine.ledger.withWriteLock(() => {
        if (!engine.index.hasIdempotencyKey(item.idempotency_key)) {
          const shelf = item.op === "save_research" || p.shelf === "kept" ? "kept" : "saved";
          engine.append({
            shelf,
            author_role: author,
            source_platform: "manual",
            source_app: "astral-cortex-cloud",
            title: p.title,
            content: p.content,
            project_slug: p.project_slug ?? null,
            tags: [...new Set([...(p.tags ?? []), "synced:cloud"])],
            idempotency_key: item.idempotency_key,
          });
        }
      });
    }
    ackIds.push(item.id);
    pulled++;
  }
  if (!dryRun && ackIds.length) {
    const ackResp = await doFetch(`${baseUrl}/api/sync/outbox/ack`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ids: ackIds }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!ackResp.ok) throw new Error(`sync outbox ack failed HTTP ${ackResp.status}`);
  }

  // 2. Compute local snapshot & hash first (zero D1 reads), short-circuit via 1-row /api/sync/state
  const marks = engine.index.listRecordMarks();
  const refused: CloudSyncReport["refused"] = { author: 0, redacted: 0, empty: 0, heavy: 0, person: 0, private: 0, unsure: 0, invalid: 0, folios: 0, digests: 0 };
  const unsureKeys: string[] = [];
  const held = new Map<string, Held>();
  const allowed: Engram[] = [];
  const refusedRecords: Engram[] = [];
  let recheck = false;
  let stamp = ledgerStamp(engine);
  const records = engine.ledger.readAll();
  for (const e of records) {
    const why = judge(e, marks.get(e.engram_id));
    if (!why) {
      // From here on everything, links, topics and digests included, is worked out from the text without its keys.
      allowed.push(ownTitle(withoutSecrets(e)));
      continue;
    }
    if (why === "unsure") unsureKeys.push(e.engram_id);
    refused[why]++;
    held.set(e.engram_id, { why, atOnce: goesAtOnce(e) || goesAtOnce({ ...e, ...marks.get(e.engram_id) }) });
    refusedRecords.push(e);
    // The cloud may hold one of these from before: it is looked for even when nothing to send has changed.
    if (why !== "author" && (e.author_role === "self" || e.author_role === "ai" || isCard(e))) recheck = true;
  }

  const kept = allowed.filter((e) => e.shelf === "kept");
  const recentSaved = allowed
    .filter((e) => e.shelf === "saved" && !e.tags.includes("layer:tool") && !isCard(e))
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, savedLimit);
  // Every card, however old: together they are the index of the heavy files.
  const cards = allowed.filter((e) => e.shelf === "saved" && isCard(e));
  const allowedById = new Map(allowed.map((e) => [e.engram_id, e]));
  // A tag that names a record which stays, or one not known here, stays behind with it.
  const nameable = new Set(allowed.map((e) => e.engram_id.toLowerCase()));
  const namesOnlyAllowed = (tag: string) => (tag.match(/eng_[0-9a-z]+/gi) ?? []).every((id) => nameable.has(id.toLowerCase()));
  const localEngrams = [...kept, ...recentSaved, ...cards].map((e) => toWire({ ...e, tags: e.tags.filter(namesOnlyAllowed) })).filter((w) => w !== null);
  const synced = new Set(localEngrams.map((e) => e.engram_id));

  const judged = judgeFolios(engine, allowedById, held, refusedRecords, cleanedInto(records));
  const folios = judged.filter((f) => !f.why);
  refused.folios = judged.length - folios.length;
  const localFolios = folios.map((f) => f.wire);

  const shadow = shadowIndex(engine, allowed, synced);
  let learned: ReturnType<typeof learnedFrom>;
  let built: Array<{ name: string; content: string }>;
  try {
    learned = learnedFrom(shadow, [...synced]);
    // Dated by the newest record, so that an unchanged set gives unchanged digests.
    const newest = allowed.reduce((latest, e) => (e.created_at > latest ? e.created_at : latest), "");
    built = recordDigests({ ...shadow.getDigestStats(), generated_at: newest });
  } finally {
    shadow.close();
  }

  const localDigests = built.map((d) => ({ ...d, sha256: sha256(d.content) }));
  const digestsDir = join(aiSessionsDir, "digests");
  if (existsSync(digestsDir)) {
    refused.digests = readdirSync(digestsDir).filter((f) => (f.endsWith(".md") || f.endsWith(".json")) && !built.some((d) => d.name === f)).length;
  }

  const settings = {
    reading_off: String(engine.index.getReadingOff()),
    writing_off: String(engine.index.getWritingOff()),
  };

  const syncHash = sha256(
    [
      ...localEngrams.map((e) => `e:${e.engram_id}:${e.sha256}`).sort(),
      ...localFolios.map((f) => `f:${f.project_slug}:${f.sha256}`).sort(),
      ...localDigests.map((d) => `d:${d.name}:${d.sha256}`).sort(),
      `cfg:${settings.reading_off}:${settings.writing_off}`,
    ].join("\n"),
  );
  const stats = {
    engrams_kept: kept.length,
    engrams_saved: recentSaved.length + cards.length,
    folios: localFolios.length,
    digests: localDigests.length,
  };

  const report = { dry_run: dryRun, pulled_from_cloud: pulled, waiting_for_worker: waiting, refused, unsure_keys: unsureKeys };
  let ready = false;
  try {
    const stateResp = await doFetch(`${baseUrl}/api/sync/state`, { headers, signal: AbortSignal.timeout(15_000) });
    if (stateResp.ok) {
      const st = (await stateResp.json()) as { sync_hash?: string; rule?: number };
      ready = st.rule === RULE;
      // A dry run goes on, so that it can list what the cloud holds.
      if (ready && !recheck && !dryRun && st.sync_hash === syncHash) {
        return {
          ...report,
          ok: true,
          worker_ready: true,
          pending_push: { engrams: 0, folios: 0, digests: 0 },
          pushed: { engrams: 0, folios: 0, digests: 0 },
          withdrawn: 0,
          to_withdraw: [],
          held_in_cloud: [],
          heavy_folios: [],
          digests_removed: [],
        };
      }
    }
  } catch {
    // No answer about the rule counts as a Worker that does not apply it.
  }

  // 3. Only fetch full manifest when sync_hash changed
  const manResp = await doFetch(`${baseUrl}/api/sync/manifest`, { headers, signal: AbortSignal.timeout(20_000) });
  if (!manResp.ok) throw new Error(`sync manifest failed HTTP ${manResp.status}`);
  const remote = (await manResp.json()) as {
    engrams: Record<string, string>;
    folios: Record<string, string>;
    digests: Record<string, string>;
  };

  const engramsToPush = localEngrams.filter((e) => remote.engrams[e.engram_id] !== e.sha256);
  // A folio also waits until the cloud holds all it cites, which is what the Worker asks too.
  const there = new Set([...engramsToPush.map((e) => e.engram_id), ...Object.keys(remote.engrams).filter((id) => remote.engrams[id] !== "withdrawn")]);
  const citable = folios.filter((f) => f.cited.every((id) => there.has(id)));
  refused.folios += folios.length - citable.length;
  const foliosToPush = citable.map((f) => f.wire).filter((f) => remote.folios[f.project_slug] !== f.sha256);
  const digestsToPush = localDigests.filter((d) => remote.digests[d.name] !== d.sha256);

  // What the cloud holds of what may not be there: blanked at once, or left and listed.
  const up = (copies: Record<string, string>, id: string) => Object.hasOwn(copies, id) && copies[id] !== "withdrawn";
  const toWithdraw: Named[] = [];
  const heldInCloud: Named[] = [];
  const engramBlanks: string[] = [];
  const folioBlanks: object[] = [];
  for (const [id, { why, atOnce }] of held) {
    if (!up(remote.engrams, id)) continue;
    (atOnce ? toWithdraw : heldInCloud).push({ id, reason: why });
    if (atOnce) engramBlanks.push(id);
  }
  for (const { why, atOnce, wire } of judged) {
    const slug = wire.project_slug;
    if (!why || !up(remote.folios, slug)) continue;
    (atOnce ? toWithdraw : heldInCloud).push({ id: slug, reason: why });
    if (atOnce) folioBlanks.push({ project_slug: slug, title: "", status: "withdrawn", markdown: "", sha256: "withdrawn" });
  }
  const known = new Set(judged.map((f) => f.wire.project_slug));
  for (const slug of Object.keys(remote.folios)) if (!known.has(slug) && up(remote.folios, slug)) heldInCloud.push({ id: slug, reason: "unknown here" });
  const digestsRemoved = Object.keys(remote.digests).filter((name) => !DIGEST_NAMES.includes(name));
  const heavyFolios = judged.filter((f) => f.why === "heavy").map((f) => f.wire.project_slug);
  const listed = { heavy_folios: heavyFolios, worker_ready: ready, to_withdraw: toWithdraw, held_in_cloud: heldInCloud, digests_removed: digestsRemoved };
  const pending = { engrams: engramsToPush.length, folios: foliosToPush.length, digests: digestsToPush.length };

  // Digests go only with a full sync, which a Worker without the rule does not get.
  const removing = ready ? digestsRemoved.length : 0;
  if (!dryRun && !opts.allowWithdraw && toWithdraw.length + removing > WITHDRAW_AT_ONCE) {
    return {
      ...report,
      ...listed,
      ok: false,
      paused: `This run would blank ${toWithdraw.length} cloud copies and remove ${removing} digests, so nothing was sent. See them with sync-cloud --dry-run, then run sync-cloud --allow-withdraw.`,
      pending_push: pending,
      pushed: { engrams: 0, folios: 0, digests: 0 },
      withdrawn: 0,
    };
  }

  /**
   * Asked again just before bytes are made: the run has waited on the network since it chose, and meanwhile a record may
   * have been redacted, made private or marked as a person. Returns those that may no longer leave.
   */
  let latest = allowedById;
  const turned = (ids: string[]) => {
    const now = ledgerStamp(engine);
    if (now !== stamp) {
      stamp = now;
      latest = new Map([...engine.ledger.readPartition("self"), ...engine.ledger.readPartition("ai")].map((e) => [e.engram_id, e]));
    }
    const current = engine.index.listRecordMarks(ids);
    const gone = new Set<string>();
    for (const id of ids) {
      const e = latest.get(id);
      const why = e ? judge(e, current.get(id)) : "invalid";
      if (!why) continue;
      gone.add(id);
      if (!held.has(id)) refused[why]++;
      held.set(id, { why, atOnce: goesAtOnce(e) || goesAtOnce(e && { ...e, ...current.get(id) }) });
    }
    return gone;
  };

  let paused: string | undefined;
  let pushedEngrams = 0, pushedFolios = 0, pushedDigests = 0, withdrawn = 0;
  if (!dryRun) {
    const pushChunk = async (payload: object) => {
      const r = await doFetch(`${baseUrl}/api/sync/push`, {
        method: "POST",
        headers,
        // Said with every part: the Worker takes none from a build that does not apply the rule.
        body: JSON.stringify({ guard: RULE, ...payload }),
        signal: AbortSignal.timeout(30_000),
      });
      if (r.status === 429) throw new DailyLimit();
      if (!r.ok) throw new Error(`sync push failed HTTP ${r.status}: ${await r.text()}`);
    };
    try {
      // Blanking first: if the day's limit stops the run, what must not be up there is already gone.
      for (let i = 0; i < engramBlanks.length; i += 25) {
        const batch = engramBlanks.slice(i, i + 25);
        await pushChunk({ engrams: batch.map(withdrawal) });
        withdrawn += batch.length;
      }
      for (let i = 0; i < folioBlanks.length; i += 25) {
        const batch = folioBlanks.slice(i, i + 25);
        await pushChunk({ folios: batch });
        withdrawn += batch.length;
      }
      if (!ready) {
        paused = "The Worker has not been updated to apply the rule, so nothing new is sent to it.";
      } else {
        let changed = false;
        for (let i = 0; i < engramsToPush.length; i += 25) {
          const batch = engramsToPush.slice(i, i + 25);
          const gone = turned(batch.map((e) => e.engram_id));
          const still = batch.filter((e) => !gone.has(e.engram_id));
          changed ||= gone.size > 0;
          if (still.length) await pushChunk({ engrams: still });
          pushedEngrams += still.length;
        }
        // Folios, digests, links and topics were worked out from every allowed record. If one has turned, they wait, and
        // so does the hash, so that the next run works them out again.
        if (turned([...allowedById.keys()]).size || changed) {
          paused = "A record changed during this run. Folios, digests and links go with the next one.";
        } else {
          await pushChunk({ folios: foliosToPush, digests: digestsToPush, settings: { ...settings, ...learned }, sync_hash: syncHash, stats, rule: RULE });
          pushedFolios = foliosToPush.length;
          pushedDigests = digestsToPush.length;
        }
      }
    } catch (err) {
      if (!(err instanceof DailyLimit)) throw err;
      paused = "The Worker's daily write limit is reached. The rest goes after 00:00 UTC.";
    }
  }

  return {
    ...report,
    ...listed,
    ok: true,
    ...(paused ? { paused } : {}),
    pending_push: pending,
    pushed: { engrams: pushedEngrams, folios: pushedFolios, digests: pushedDigests },
    withdrawn: dryRun ? toWithdraw.length : withdrawn,
  };
}
