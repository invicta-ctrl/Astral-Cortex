// What may leave this machine: the one allowlist. Anything unknown, missing or misspelt is refused.
// The PC's cloud sync and the Cortex Worker both use it.
import { createHash } from "node:crypto";
import { removeSecrets, withoutSecrets } from "../secrets.js";

export type Refusal = "author" | "redacted" | "empty" | "heavy" | "person" | "private" | "unsure" | "invalid";

/**
 * The owner's word of 2026-12-30: private records may be in the cloud, keys never. Two more rules hold until the owner
 * says otherwise, each in one place: whose records leave (here), and whether people records stay.
 */
const AUTHORS: ReadonlySet<unknown> = new Set(["self", "ai"]);
const PEOPLE_STAY = true;
/**
 * Records marked private stay too. The owner once said they may go; the newer mission says never, and the stricter one
 * holds until the owner answers. This line is the whole change either way; `rule` exists for the tests of both answers.
 */
export const PRIVATE_STAYS = true;
export const rule = { privateStays: PRIVATE_STAYS };
const SHELVES: ReadonlySet<unknown> = new Set(["kept", "saved"]);
/** The people words of feat/self-learning (src/math/exclusion.ts). A record has no person type, so these mark one. */
const PEOPLE: ReadonlySet<string> = new Set("person persons people peoples contact contacts aboutpeople tao kontak".split(" "));

/**
 * The digests that may leave: their numbers and words are built from allowed records alone. The files other tools write
 * beside them hold words that cannot be checked, so they stay.
 */
export const DIGEST_NAMES: readonly string[] = ["sessions-index.json", "project-activity.md"];
/** Sent with the digests, so the Worker takes none from a build that does not apply this rule. */
export const RULE = 1;

const CARD_FIELDS: ReadonlySet<string> = new Set(["artifact_type", "location", "sha256", "summary", "meta"]);

/**
 * A pointer to a heavy file, as `registerArtifact` writes it: where the file is and what it is, never its bytes. The
 * owner's word: heavy files stay, their index goes. It is the one record by "other" that leaves, and only in this shape.
 */
export function isCard(record: unknown): boolean {
  const r = record as Record<string, unknown> | null | undefined;
  if (!r || r.author_role !== "other" || !Array.isArray(r.tags) || !r.tags.includes("layer:artifact")) return false;
  if (typeof r.content !== "string" || r.content.length > 2048) return false;
  try {
    const card = JSON.parse(r.content) as Record<string, unknown>;
    return Object.keys(card).every((field) => CARD_FIELDS.has(field))
      && ["artifact_type", "location", "sha256", "summary"].every((field) => typeof card[field] === "string");
  } catch {
    return false;
  }
}

const fold = (text: string) => text.normalize("NFKD").replace(/[\p{M}\p{Cf}]/gu, "").toLowerCase();
const holds = (text: string, words: ReadonlySet<string>) => fold(text).split(/[^\p{L}\p{N}]+/u).some((word) => words.has(word));
/** A note can say what it is about in its front matter. A block that never ends is read to the end. */
const frontMatterOf = (content: string) => /^\s*---[ \t]*\r?\n([\s\S]*?)(\r?\n---|$)/.exec(content)?.[1] ?? "";

export function aboutPeople(text: string): boolean {
  return holds(text, PEOPLE);
}

/** The private words of feat/self-learning (src/math/exclusion.ts). */
const PRIVATE: ReadonlySet<string> = new Set("private isprivate confidential secret secrets sensitive pribado lihim sikreto kumpidensyal".split(" "));
const NOT_PRIVATE = /^private[ \t]*:[ \t]*(false|no|off|0)$/;
/** "#word", but not glued to a word, a path or an entity, so that a web address keeps its #fragment. */
const HASH_TAG = /(?<![\p{L}\p{N}/&])[#\uFF03\uFE5F][^\s#\uFF03\uFE5F]+/gu;

/** Whether the record says of itself that it is private: in front matter, a tag, its folder or a #tag in its words. */
export function markedPrivate(title: string, content: string, tags: readonly string[], projectSlug: string | null): boolean {
  const front = frontMatterOf(content).split("\n").filter((line) => !NOT_PRIVATE.test(fold(line).trimEnd()));
  return [...tags, projectSlug ?? "", ...front, ...(title.match(HASH_TAG) ?? []), ...(content.match(HASH_TAG) ?? [])]
    .some((part) => holds(part, PRIVATE));
}

/** Heavy files stay: over this many bytes, or the text of an artifact file, only a card of it may leave. */
const HEAVY = 64 * 1024;
export const heavy = (content: string) => content.length > HEAVY || new TextEncoder().encode(content).length > HEAVY;

/** Whether the record is private, by its own flag or a mark in it. */
function isPrivate(r: Record<string, unknown>): boolean {
  if (r.private === true) return true;
  const { title, content, tags, project_slug } = r;
  return typeof title === "string" && typeof content === "string" && Array.isArray(tags)
    && markedPrivate(title, content, tags.map(String), typeof project_slug === "string" ? project_slug : null);
}

/** Null when the record may leave. */
export function refusalOf(record: unknown): Refusal | null {
  if (!record || typeof record !== "object") return "invalid";
  const r = record as Record<string, unknown>;
  if (!AUTHORS.has(r.author_role) && !isCard(r)) return "author";
  if (r.redacted !== false) return "redacted";
  if (r.content === null) return "empty";
  const { engram_id, shelf, title, content, tags, project_slug } = r;
  if (
    typeof engram_id !== "string" || !engram_id || !SHELVES.has(shelf) || typeof title !== "string" || typeof content !== "string"
    || !Array.isArray(tags) || !tags.every((t) => typeof t === "string")
    || !(project_slug === null || project_slug === undefined || typeof project_slug === "string")
  ) return "invalid";
  if (heavy(content) || (tags.includes("layer:artifact") && !isCard(r))) return "heavy";
  if (PEOPLE_STAY && [...tags, project_slug ?? "", frontMatterOf(content)].some(aboutPeople)) return "person";
  // Missing or unknown counts as private: only a plain `false` with no mark of its own lets a record go.
  if (rule.privateStays && (r.private !== false || markedPrivate(title, content, tags, project_slug ?? null))) return "private";
  // What may hold a key and cannot be told stays here, and is listed.
  return [title, content, ...tags, project_slug ?? ""].some((part) => removeSecrets(String(part)).unsure.length) ? "unsure" : null;
}

/**
 * What is blanked in the cloud without asking: redacted or another's. Anything else that is refused, a person
 * match above all, only stops being sent: a word like "contact" in an ordinary note must not erase its copy.
 */
export function goesAtOnce(record: object | undefined): boolean {
  const r = record as Record<string, unknown> | undefined;
  if (!r) return false;
  // While private records stay, a copy of one that the cloud holds is withdrawn like a redacted one.
  return r.redacted === true || (r.author_role === "other" && !isCard(r)) || (rule.privateStays && isPrivate(r));
}

const wordsOf = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const QUOTE = 8;

/**
 * Which of these texts repeat one of the sources that existed when they were written: eight words in a row, or all of a
 * shorter text of five words or more. Shorter than that says too little to be a quote.
 */
export function quoted(texts: Array<{ text: string; written: string }>, sources: Iterable<{ text: string; created_at: string }>): Set<number> {
  const runs = new Map<string, number[]>();
  const sizes = new Set<number>();
  texts.forEach(({ text }, i) => {
    const words = wordsOf(text);
    const size = Math.min(QUOTE, words.length);
    if (size < 5) return;
    sizes.add(size);
    for (let at = 0; at + size <= words.length; at++) {
      const run = words.slice(at, at + size).join(" ");
      runs.set(run, [...(runs.get(run) ?? []), i]);
    }
  });
  const found = new Set<number>();
  if (!runs.size) return found;
  for (const source of sources) {
    const words = wordsOf(source.text);
    for (const size of sizes) {
      for (let at = 0; at + size <= words.length; at++) {
        for (const i of runs.get(words.slice(at, at + size).join(" ")) ?? []) if (!(source.created_at > texts[i]!.written)) found.add(i);
      }
    }
  }
  return found;
}

/** Whether all of `text`, word for word, is in one of these. */
export function heldBy(text: string, sources: string[]): boolean {
  const run = ` ${wordsOf(text).join(" ")} `;
  return sources.some((source) => ` ${wordsOf(source).join(" ")} `.includes(run));
}

/** The only way a record becomes bytes: checked again here, and only these fields. */
export function toWire(record: unknown) {
  if (refusalOf(record)) return null;
  const e = withoutSecrets(record) as {
    engram_id: string; created_at: string; shelf: "kept" | "saved"; author_role: "self" | "ai" | "other"; source_platform: string;
    source_app?: string | null; title: string; content: string; project_slug?: string | null; tags: string[];
  };
  // A card goes whole, or not at all if taking a key out of it spoiled its shape.
  if (e.author_role === "other" && !isCard(e)) return null;
  const content = e.shelf === "saved" && e.author_role !== "other" ? e.content.slice(0, 800) : e.content;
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
    tags: e.tags,
    redacted: false,
    // The Worker cannot see the mark for itself: it is told, and refuses a record without it.
    private: isPrivate(record as Record<string, unknown>),
    sha256: createHash("sha256").update(`${e.engram_id}\n${e.shelf}\n${e.title}\n${content}\nfalse\n${e.tags.join(",")}`).digest("hex"),
  };
}

/** A record the cloud already holds and may no longer hold: its ID and nothing of it, which blanks the copy there. */
export function withdrawal(engram_id: string) {
  return {
    engram_id, created_at: "", shelf: "saved", author_role: "", source_platform: "", source_app: "",
    title: "", content: "", project_slug: null, tags: [] as string[], redacted: true, sha256: "withdrawn",
  };
}
