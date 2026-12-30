import type { CortexIndex } from "../index/sqlite.js";
import { tagSingleDocument, type TfIdfDocument, type WeightedTag } from "../math/tfidf.js";
import type { Engram } from "../types.js";

export type NodeLifecycleState = "settled" | "organizing" | "orphan";

export interface ParsedMarkdownNote {
  frontmatter: Record<string, string | string[] | boolean>;
  body: string;
  wikilinks: string[];
  tags: string[];
  isSystemReadme: boolean;
  isIndexExcluded: boolean;
}

const FM_BLOCK_RE = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const FM_SYSTEM_README_TRUE_RE = /^system_readme\s*:\s*(?:"true"|'true'|true)(?:\s+#.*)?\s*$/im;
const FM_INDEX_FALSE_RE = /^index\s*:\s*(?:"false"|'false'|false)(?:\s+#.*)?\s*$/im;

function stripInlineYamlComment(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const q = trimmed[0]!;
    const end = trimmed.indexOf(q, 1);
    if (end !== -1) return trimmed.slice(0, end + 1);
  }
  return trimmed.replace(/\s+#.*$/, "").trim();
}

/** Fast deterministic check for YAML frontmatter marking a file `system_readme: true` or `index: false`. */
export function hasSystemReadmeFrontmatter(markdown: string | null | undefined): boolean {
  if (!markdown) return false;
  const fmMatch = markdown.match(FM_BLOCK_RE);
  if (!fmMatch || !fmMatch[1]) return false;
  return FM_SYSTEM_README_TRUE_RE.test(fmMatch[1]) || FM_INDEX_FALSE_RE.test(fmMatch[1]);
}

/** Tier 2: Deterministic YAML frontmatter & [[wikilink]] parser (zero dependencies, zero AI). */
export class FrontmatterParser {
  parse(markdown: string): ParsedMarkdownNote {
    const frontmatter: Record<string, string | string[] | boolean> = {};
    let body = markdown;

    const fmMatch = markdown.match(FM_BLOCK_RE);
    if (fmMatch) {
      body = markdown.slice(fmMatch[0].length);
      for (const line of fmMatch[1].split(/\r?\n/)) {
        const idx = line.indexOf(":");
        if (idx === -1) continue;
        const key = line.slice(0, idx).trim();
        const rawVal = line.slice(idx + 1).trim();
        if (!key) continue;
        if (rawVal.startsWith("[")) {
          const closeIdx = rawVal.lastIndexOf("]");
          if (closeIdx !== -1) {
            frontmatter[key] = rawVal
              .slice(1, closeIdx)
              .split(",")
              .map((s) => s.trim().replace(/^["']|["']$/g, ""))
              .filter(Boolean);
            continue;
          }
        }
        const val = stripInlineYamlComment(rawVal);
        const unquoted = val.replace(/^["']|["']$/g, "");
        if (
          (key === "system_readme" || key === "index") &&
          (unquoted.toLowerCase() === "true" || unquoted.toLowerCase() === "false")
        ) {
          frontmatter[key] = unquoted.toLowerCase() === "true";
        } else {
          frontmatter[key] = unquoted;
        }
      }
    }

    const isSystemReadme = frontmatter.system_readme === true;
    const isIndexExcluded = frontmatter.index === false || isSystemReadme;

    const wikilinks = [...new Set(
      Array.from(body.matchAll(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g), (m) => m[1].trim()).filter(Boolean),
    )];

    const inlineTags = Array.from(body.matchAll(/(?:^|\s)#([a-zA-Z0-9][a-zA-Z0-9/_-]{1,48})/g), (m) =>
      m[1].toLowerCase(),
    );
    const fmTags = Array.isArray(frontmatter.tags)
      ? frontmatter.tags.map((t) => t.toLowerCase())
      : typeof frontmatter.tags === "string" && frontmatter.tags
        ? [frontmatter.tags.toLowerCase()]
        : [];
    const sysTags: string[] = [];
    if (isSystemReadme) sysTags.push("system:readme");
    if (frontmatter.index === false) sysTags.push("index:false");

    return {
      frontmatter,
      body: body.trim(),
      wikilinks,
      tags: [...new Set([...fmTags, ...inlineTags, ...sysTags])],
      isSystemReadme,
      isIndexExcluded,
    };
  }
}

/** Tier 2: Deterministic TF-IDF tagger with authorship boost. */
export class TfIdfTagger {
  tag(engram: Engram, background: readonly TfIdfDocument[] = [], k = 6): WeightedTag[] {
    const text = `${engram.title} ${engram.content ?? ""}`.trim();
    return tagSingleDocument(
      { id: engram.engram_id, text, author_role: engram.author_role },
      background,
      k,
    );
  }
}

/** Classifies a node into `settled | organizing | orphan` based on tag/link/project connectivity. */
export function classifyNodeState(engram: Engram, synapseCount: number): NodeLifecycleState {
  if (synapseCount === 0 && engram.tags.length === 0 && !engram.project_slug) {
    return "orphan";
  }
  if (synapseCount >= 2 || (synapseCount >= 1 && engram.tags.length >= 2)) {
    return "settled";
  }
  return "organizing";
}

export interface IndexedNodeReport {
  engram_id: string;
  tags: WeightedTag[];
  state: NodeLifecycleState;
  fts_layer: "fts_human" | "fts_ai" | "engrams_fts";
  elapsed_ms: number;
}

/**
 * Tier 2 Single-Writer Debounced Indexer (500 ms debounce default).
 * Wires FrontmatterParser + TfIdfTagger + dual fts_human/fts_ai indexing + lifecycle classification.
 */
export class DebouncedIndexer {
  private readonly pending = new Map<string, Engram>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  readonly frontmatter = new FrontmatterParser();
  readonly tagger = new TfIdfTagger();

  constructor(
    private readonly index: CortexIndex,
    private readonly debounceMs = 500,
  ) {}

  enqueue(engram: Engram, onFlushed?: (reports: IndexedNodeReport[]) => void): void {
    this.pending.set(engram.engram_id, engram);
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      const reports = this.flush();
      if (onFlushed) onFlushed(reports);
    }, this.debounceMs);
  }

  flush(background: readonly TfIdfDocument[] = []): IndexedNodeReport[] {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const batch = [...this.pending.values()];
    this.pending.clear();
    return batch.map((eng) => this.indexNow(eng, background));
  }

  indexNow(engram: Engram, background: readonly TfIdfDocument[] = []): IndexedNodeReport {
    const t0 = performance.now();
    const weighted = this.tagger.tag(engram, background, 6);
    const mergedTags = [...new Set([...engram.tags, ...weighted.map((w) => w.tag)])];
    const enriched: Engram = { ...engram, tags: mergedTags };
    this.index.indexEngram(enriched);

    const neighbors = this.index.getNeighbors(engram.engram_id);
    const state = classifyNodeState(enriched, neighbors.length);
    const ftsLayer = engram.author_role === "self"
      ? "fts_human"
      : engram.author_role === "ai"
        ? "fts_ai"
        : "engrams_fts";

    return {
      engram_id: engram.engram_id,
      tags: weighted,
      state,
      fts_layer: ftsLayer,
      elapsed_ms: Number((performance.now() - t0).toFixed(3)),
    };
  }
}
