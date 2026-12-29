import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { CortexEngine } from "../engine.js";
import { defaultAiSessionsDir } from "../ingest/adapters/index.js";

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
}

export interface CloudSyncReport {
  ok: boolean;
  dry_run: boolean;
  /** Set when the Worker reached its write limit for the day: the next sync after 00:00 UTC sends the rest. */
  paused?: string;
  pulled_from_cloud: number;
  pushed: { engrams: number; folios: number; digests: number };
  pending_push: { engrams: number; folios: number; digests: number };
}

const RELATED = 3;

/** The Worker wrote all it may today. */
class DailyLimit extends Error {}

/**
 * Which of the synced records belong together, and what the kept ones are about, worked out here so that the Worker only
 * has to read one row each. Only records that are up there are named; a private one is in neither.
 */
function learnedFrom(engine: CortexEngine, synced: string[]) {
  const there = new Set(synced);
  const related: Record<string, string[]> = {};
  for (const id of synced) {
    const found = engine.index.getNeighbors(id).map((edge) => (edge.source_id === id ? edge.target_id : edge.source_id)).filter((other) => there.has(other));
    if (found.length) related[id] = [...new Set(found)].slice(0, RELATED);
  }
  const topics = engine.index.topics()
    .map(({ words, engrams }) => ({ words, engrams: engrams.filter((e) => there.has(e.engram_id)) }))
    .filter(({ engrams }) => engrams.length > 1);
  return { related: JSON.stringify(related), topics: JSON.stringify(topics) };
}

/**
 * Bidirectional sync between local Astral Cortex (hash-chained ledger + SQLite + digests)
 * and the always-on Cloudflare Worker (D1).
 *
 * 1. Pulls cloud writes from /api/sync/outbox into the local cryptographic ledger (idempotent).
 * 2. Pushes kept Engrams, Living Folios, <2KB digests, recent scrubbed session summaries, and kill-switch flags.
 */
export async function syncCortexCloud(engine: CortexEngine, opts: CloudSyncOptions = {}): Promise<CloudSyncReport> {
  const aiSessionsDir = resolve(opts.aiSessionsDir ?? defaultAiSessionsDir());
  const envCfg = parseEnvFile(join(aiSessionsDir, "state", "watchdog.env"));
  const baseUrl = (opts.baseUrl ?? process.env.ASTRAL_CORTEX_CLOUD_URL ?? envCfg.ASTRAL_CORTEX_CLOUD_URL ?? "").replace(/\/+$/, "");
  const token = opts.token ?? process.env.ASTRAL_CORTEX_TOKEN ?? envCfg.ASTRAL_CORTEX_TOKEN ?? "";
  const dryRun = Boolean(opts.dryRun);
  const savedLimit = opts.savedLimit ?? 300;
  const doFetch = opts.fetchImpl ?? fetch;

  if (!baseUrl) {
    throw new Error("ASTRAL_CORTEX_CLOUD_URL is missing (set env or ai-sessions/state/watchdog.env).");
  }

  if (token.length < 32) {
    throw new Error("ASTRAL_CORTEX_TOKEN is missing or shorter than 32 chars (set env or ai-sessions/state/watchdog.env).");
  }
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  // 1. PULL: Cloud outbox -> Local cryptographic ledger
  let pulled = 0;
  const outResp = await doFetch(`${baseUrl}/api/sync/outbox`, { headers, signal: AbortSignal.timeout(15_000) });
  if (!outResp.ok) throw new Error(`sync outbox failed HTTP ${outResp.status}`);
  const { items = [] } = (await outResp.json()) as {
    items: Array<{ id: number; op: string; idempotency_key: string; payload_json: string }>;
  };

  const ackIds: number[] = [];
  for (const item of items) {
    const p = JSON.parse(item.payload_json) as {
      title: string; content: string; project_slug?: string | null; tags?: string[]; shelf?: "kept" | "saved";
    };
    if (!dryRun) {
      engine.ledger.withWriteLock(() => {
        if (!engine.index.hasIdempotencyKey(item.idempotency_key)) {
          const shelf = item.op === "save_research" || p.shelf === "kept" ? "kept" : "saved";
          engine.append({
            shelf,
            author_role: "self",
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
  const allLedger = engine.ledger.readAll();
  const keptEngrams = allLedger.filter((e) => e.shelf === "kept" && !e.private);
  const recentSaved = allLedger
    .filter(
      (e) =>
        e.shelf === "saved"
        && !e.private
        && !e.redacted
        && (e.author_role === "self" || e.author_role === "ai")
        && !(e.tags ?? []).includes("layer:tool"),
    )
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, savedLimit);

  const localEngrams = [...keptEngrams, ...recentSaved].map((e) => {
    const content = e.shelf === "saved" ? (e.content ?? "").slice(0, 800) : (e.content ?? "");
    const hash = sha256(`${e.engram_id}\n${e.shelf}\n${e.title}\n${content}\n${e.redacted}\n${(e.tags ?? []).join(",")}`);
    return {
      engram_id: e.engram_id,
      created_at: e.created_at,
      shelf: e.shelf,
      author_role: e.author_role,
      source_platform: e.source_platform,
      source_app: e.source_app ?? e.source_platform,
      title: e.title,
      content,
      project_slug: e.project_slug ?? null,
      tags: e.tags ?? [],
      redacted: Boolean(e.redacted),
      sha256: hash,
    };
  });

  const localFolios = engine.index.listFolios().map((f) => {
    const slug = f.project_slug ?? f.folio_id;
    const markdown =
      f.export_path && existsSync(f.export_path)
        ? readFileSync(f.export_path, "utf8")
        : `# ${f.title}\n\n` + f.sections.map((s) => `## ${s.heading}\n` + s.lines.map((l) => `- ${l.text}`).join("\n")).join("\n\n");
    return {
      project_slug: slug,
      title: f.title,
      status: f.status,
      markdown,
      sha256: sha256(`${slug}\n${f.title}\n${f.status}\n${markdown}`),
    };
  });

  const digestsDir = join(aiSessionsDir, "digests");
  const localDigests: Array<{ name: string; content: string; sha256: string }> = [];
  if (existsSync(digestsDir)) {
    for (const file of readdirSync(digestsDir).filter((f) => f.endsWith(".md") || f.endsWith(".json"))) {
      const content = readFileSync(join(digestsDir, file), "utf8");
      localDigests.push({ name: file, content, sha256: sha256(content) });
    }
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
    engrams_kept: keptEngrams.filter((e) => !e.redacted).length,
    engrams_saved: recentSaved.length,
    folios: localFolios.length,
    digests: localDigests.length,
  };

  try {
    const stateResp = await doFetch(`${baseUrl}/api/sync/state`, { headers, signal: AbortSignal.timeout(15_000) });
    if (stateResp.ok) {
      const st = (await stateResp.json()) as { sync_hash?: string };
      if (st.sync_hash === syncHash) {
        return {
          ok: true,
          dry_run: dryRun,
          pulled_from_cloud: pulled,
          pending_push: { engrams: 0, folios: 0, digests: 0 },
          pushed: { engrams: 0, folios: 0, digests: 0 },
        };
      }
    }
  } catch {
    // older worker without /api/sync/state falls through to manifest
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
  const foliosToPush = localFolios.filter((f) => remote.folios[f.project_slug] !== f.sha256);
  const digestsToPush = localDigests.filter((d) => remote.digests[d.name] !== d.sha256);

  let paused: string | undefined;
  let pushedEngrams = 0, pushedFolios = 0, pushedDigests = 0;
  if (!dryRun) {
    const pushChunk = async (payload: object) => {
      const r = await doFetch(`${baseUrl}/api/sync/push`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(30_000),
      });
      if (r.status === 429) throw new DailyLimit();
      if (!r.ok) throw new Error(`sync push failed HTTP ${r.status}: ${await r.text()}`);
    };
    try {
      for (let i = 0; i < engramsToPush.length; i += 25) {
        const batch = engramsToPush.slice(i, i + 25);
        await pushChunk({ engrams: batch });
        pushedEngrams += batch.length;
      }
      const learned = learnedFrom(engine, localEngrams.filter((e) => !e.redacted).map((e) => e.engram_id));
      await pushChunk({ folios: foliosToPush, digests: digestsToPush, settings: { ...settings, ...learned }, sync_hash: syncHash, stats });
      pushedFolios = foliosToPush.length;
      pushedDigests = digestsToPush.length;
    } catch (err) {
      if (!(err instanceof DailyLimit)) throw err;
      paused = "The Worker's daily write limit is reached. The rest goes after 00:00 UTC.";
    }
  }

  return {
    ok: true,
    dry_run: dryRun,
    ...(paused ? { paused } : {}),
    pulled_from_cloud: pulled,
    pending_push: { engrams: engramsToPush.length, folios: foliosToPush.length, digests: digestsToPush.length },
    pushed: { engrams: pushedEngrams, folios: pushedFolios, digests: pushedDigests },
  };
}
