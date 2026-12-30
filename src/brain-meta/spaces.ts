import { existsSync, readFileSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";

export const CANONICAL_SPACES = [
  "Astral Ecosystem",
  "Kawing & Co.",
  "Logistics Hub",
  "AI Drama Studio",
  "Civil Engineering",
  "Personal Life",
  "Leadership & Organizations",
  "Research & Innovation",
  "Finance",
  "Unsorted",
] as const;

export type CanonicalSpace = (typeof CANONICAL_SPACES)[number];

export interface SpaceResolution {
  space_name: CanonicalSpace;
  subproject: string | null;
}

const SUBFOLDER_SEGMENTS = new Set([
  "src",
  "dist",
  "web",
  "app",
  "03-production",
  "shots",
  "server",
  "client",
  "frontend",
  "backend",
  "tests",
  "test",
  "scripts",
  "build",
  "out",
  "target",
  "src-tauri",
  "public",
  "docs",
]);

const WORKTREE_CONTAINER_SEGMENTS = new Set([
  "worktrees",
  ".worktrees",
  "packages",
  "apps",
]);

const JUNK_BASENAMES = new Set([
  "app",
  "sync",
  "living",
  "fresh",
  "figures",
  "figure-tools",
  "desktop-ready",
  "email",
  "nav",
  "src",
  "dist",
  "main",
  "my-app",
  "projects",
  "audit",
  "tmp",
  "temp",
  "scratch",
  "work",
  "repos",
  "repo",
  "code",
  "users",
  "home",
  "desktop",
  "documents",
  "downloads",
]);

// Docker/Claude-style random adjective-noun(-hex) worktree names (e.g. charming-mendeleev-abc123)
const DOCKER_ADJECTIVES = [
  "admiring", "adoring", "affectionate", "agitated", "amazing", "angry", "awesome",
  "beautiful", "blissful", "bold", "boring", "brave", "busy", "charming", "clever",
  "cool", "compassionate", "competent", "condescending", "confident", "cranky", "crazy",
  "dazzling", "determined", "distracted", "dreamy", "eager", "ecstatic", "elastic",
  "elated", "elegant", "eloquent", "epic", "exciting", "fervent", "festive", "flamboyant",
  "focused", "friendly", "frosty", "funny", "gallant", "gifted", "goofy", "gracious",
  "great", "happy", "hardcore", "heuristic", "hopeful", "hungry", "infallible", "inspiring",
  "intelligent", "interesting", "jolly", "jovial", "keen", "kind", "laughing", "loving",
  "lucid", "magical", "modest", "musing", "mystifying", "naughty", "nervous", "nice",
  "nifty", "nostalgic", "objective", "optimistic", "peaceful", "pedantic", "pensive",
  "practical", "priceless", "quirky", "quizzical", "recursing", "relaxed", "reverent",
  "romantic", "sad", "serene", "sharp", "silly", "sleepy", "stoic", "strange", "stupefied",
  "suspicious", "sweet", "tender", "thirsty", "trusting", "unruffled", "upbeat", "vibrant",
  "vigilant", "vigorous", "wizardly", "wonderful", "xenodochial", "youthful", "zealous", "zen",
];
const DOCKER_NAME_RE = new RegExp(`^(?:${DOCKER_ADJECTIVES.join("|")})-[a-z]{3,20}(?:-[a-z0-9]{2,12})?$`, "i");
const HOME_DIR_RE = /^(?:[a-z]:[\\/]+users|\/(?:users|home))[\\/]+[^\\/]+$/i;
const GIT_WORKTREE_POINTER_RE = /^gitdir:\s*(.+)$/im;
const SLUG_CLEAN_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

let cachedUsername: string | null = null;
function currentOsUsername(): string {
  if (cachedUsername !== null) return cachedUsername;
  try {
    cachedUsername = userInfo().username.toLowerCase();
  } catch {
    cachedUsername = (process.env.USER ?? process.env.USERNAME ?? "").toLowerCase();
  }
  return cachedUsername;
}

function slugify(raw: string): string | null {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");
  return SLUG_CLEAN_RE.test(cleaned) ? cleaned : null;
}

/** Returns true if a basename/slug is a junk/worktree/temp/home name that must not become a project group. */
export function isJunkProjectSlug(raw: string | null | undefined): boolean {
  if (!raw) return true;
  const s = slugify(raw);
  if (!s) return true;
  if (JUNK_BASENAMES.has(s)) return true;
  if (s === currentOsUsername() && s.length > 0) return true;
  if (s.startsWith("a100-test") || s.startsWith("scratch-")) return true;
  if (DOCKER_NAME_RE.test(s)) return true;
  return false;
}

/** Resolves a path to its main git repo root if `.git` exists on disk (follows worktree `.git` files). */
function resolveGitMainRoot(absPath: string): string | null {
  let cur = absPath;
  for (let i = 0; i < 12; i++) {
    const dotGit = join(cur, ".git");
    if (existsSync(dotGit)) {
      try {
        const st = statSync(dotGit);
        if (st.isDirectory()) return cur;
        if (st.isFile()) {
          const text = readFileSync(dotGit, "utf8");
          const m = GIT_WORKTREE_POINTER_RE.exec(text);
          if (m?.[1]) {
            const gitDir = resolve(cur, m[1].trim());
            const norm = gitDir.replace(/\\/g, "/");
            const wtMarker = "/.git/worktrees/";
            const idx = norm.toLowerCase().indexOf(wtMarker);
            if (idx > 0) {
              return gitDir.slice(0, idx);
            }
          }
          return cur;
        }
      } catch {
        return cur;
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

/**
 * Normalizes any Windows or POSIX working directory to its canonical parent project slug.
 * Walks up past worktree/subfolder segments and resolves `.git` worktree pointers to the main repo checkout.
 * Returns `null` for junk/temp/random-worktree/home-directory paths.
 */
export function normalizeCwdToProject(cwd: string | null | undefined): string | null {
  if (!cwd || !cwd.trim()) return null;
  const trimmed = cwd.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return null;

  // Reject bare user home directories outright (e.g. C:\Users\<name>, /home/<name>)
  if (HOME_DIR_RE.test(trimmed)) return null;

  // If path exists locally inside a git repo (including worktrees), prefer the main checkout root
  if (existsSync(trimmed)) {
    const gitRoot = resolveGitMainRoot(resolve(trimmed));
    if (gitRoot) {
      const segs = gitRoot.replace(/\\/g, "/").split("/").filter(Boolean);
      const base = segs[segs.length - 1];
      if (base && !isJunkProjectSlug(base)) return slugify(base);
    }
  }

  // Pure lexical walk-up (works cross-OS for historical transcripts whose paths don't exist locally)
  const norm = trimmed.replace(/\\/g, "/");
  const segs = norm.split("/").filter(Boolean);
  // Strip Windows drive segment (e.g. "D:")
  if (segs.length > 0 && /^[a-z]:$/i.test(segs[0]!)) segs.shift();

  // If the path contains a worktree/monorepo/source boundary segment, truncate to its parent repo folder
  for (let i = 0; i < segs.length; i++) {
    const low = segs[i]!.toLowerCase();
    if (
      WORKTREE_CONTAINER_SEGMENTS.has(low) ||
      low === "src" ||
      low === "dist" ||
      low === "src-tauri" ||
      low === "03-production" ||
      low === "shots"
    ) {
      segs.length = i;
      break;
    }
  }

  // ATK-1D: If any remaining segment is a temp/scratch/a100-test/Docker random worktree dir, reject to null
  for (const seg of segs) {
    const s = slugify(seg);
    if (s && (s.startsWith("scratch-") || s.startsWith("a100-test") || DOCKER_NAME_RE.test(s))) {
      return null;
    }
  }

  while (segs.length > 0) {
    const last = segs[segs.length - 1]!;
    const low = last.toLowerCase();
    const prevLow = segs.length >= 2 ? segs[segs.length - 2]!.toLowerCase() : "";

    if (WORKTREE_CONTAINER_SEGMENTS.has(prevLow)) {
      segs.pop();
      segs.pop();
      continue;
    }
    if (SUBFOLDER_SEGMENTS.has(low) || WORKTREE_CONTAINER_SEGMENTS.has(low)) {
      segs.pop();
      continue;
    }
    // Stop if we've walked up to a bare user home folder (Users/<name> or home/<name>)
    if (prevLow === "users" || prevLow === "home") {
      return null;
    }
    if (isJunkProjectSlug(low)) {
      return null;
    }
    return slugify(last);
  }

  return null;
}

function toTitleCaseSlug(slug: string): string {
  const ACRONYMS = new Map<string, string>([
    ["ai", "AI"],
    ["api", "API"],
    ["cli", "CLI"],
    ["mcp", "MCP"],
    ["mcps", "MCPs"],
    ["ipc", "IPC"],
    ["ui", "UI"],
    ["cele", "CELE"],
    ["rca", "RCA"],
    ["hau", "HAU"],
    ["usc", "USC"],
    ["lh", "LH"],
  ]);
  return slug
    .split("-")
    .filter(Boolean)
    .map((part) => ACRONYMS.get(part) ?? part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

const ASTRAL_SUBPROJECTS: ReadonlyArray<[RegExp, string]> = [
  [/^(?:memoria|astral-memoria)$/, "Memoria"],
  [/^(?:astral-brain|brain)$/, "Astral Brain"],
  [/^(?:cortex|astral-cortex)$/, "Astral Cortex"],
  [/^(?:router|astral-router)$/, "Astral Router"],
  [/^(?:bridge|astral-bridge)/, "Astral Bridge"],
  [/^(?:mcps|astral-mcps)$/, "Astral MCPs"],
  [/^(?:contracts|astral-contracts)$/, "Astral Contracts"],
  [/^astral-knowledge-vault$/, "Astral Knowledge Vault"],
  [/^astral-suite/, "Astral Suite"],
  [/^astral-core/, "Astral Core"],
  [/^a100-test/, "Astral Core"],
];

const CIVIL_RE = /\b(?:cele|steeldes|rca\s+thesis|reinforced\s+concrete|structural\s+engineering|civil\s+engineering|beam\s+design|column\s+design|truss|footing|seismic|nscp)\b/i;
const LEADERSHIP_RE = /\b(?:hau[- ]?usc|angelite|student\s+council|university\s+student\s+council|student\s+org|student\s+government|parliament|senate\s+bill)\b/i;
const FINANCE_RE = /\b(?:budget|financial|accounting|invoice|tax(?:es|ation)?|expense\s+tracker|cash\s*flow|ledger\s+balance|payroll|reimburse(?:ment)?|receipts?)\b/i;
const PERSONAL_RE = /\b(?:workout|gym|fitness|journal|daily\s+log|morning\s+routine|gratitude|sleep\s+log|habit\s+tracker|personal\s+note|reflection)\b/i;
const RESEARCH_RE = /\b(?:literature\s+review|research\s+paper|benchmark\s+study|hypothesis|experiment(?:al)?\s+results|arxiv|citation\s+graph)\b/i;

export interface ResolveSpaceInput {
  project_slug?: string | null;
  cwd?: string | null;
  title?: string | null;
  content?: string | null;
  tags?: readonly string[];
  shelf?: "kept" | "saved";
}

/**
 * Deterministic rollup into the 10 canonical Title-Case Spaces + clean Title-Case subproject.
 * Zero LLM calls, zero disk writes.
 */
export function resolveSpaceAndSubproject(input: ResolveSpaceInput): SpaceResolution {
  const rawSlug = input.project_slug?.trim().toLowerCase() ?? null;
  const normFromCwd = input.cwd ? normalizeCwdToProject(input.cwd) : null;
  const effectiveSlug =
    normFromCwd ??
    (rawSlug && !isJunkProjectSlug(rawSlug) ? slugify(rawSlug) : null);

  // 1. Slug-first deterministic mapping for known workspaces
  if (effectiveSlug) {
    // Astral Ecosystem
    for (const [re, label] of ASTRAL_SUBPROJECTS) {
      if (re.test(effectiveSlug)) {
        return { space_name: "Astral Ecosystem", subproject: label };
      }
    }
    if (effectiveSlug.startsWith("astral")) {
      return { space_name: "Astral Ecosystem", subproject: toTitleCaseSlug(effectiveSlug) };
    }

    // Kawing & Co.
    if (effectiveSlug.startsWith("salo")) {
      return { space_name: "Kawing & Co.", subproject: "Salo by Kawing" };
    }
    if (effectiveSlug.startsWith("kawing")) {
      return { space_name: "Kawing & Co.", subproject: "Kawing & Co." };
    }
    if (effectiveSlug.startsWith("persona")) {
      return { space_name: "Kawing & Co.", subproject: "Persona by Kawing" };
    }

    // Logistics Hub
    if (effectiveSlug === "logistics-hub" || effectiveSlug === "lh" || effectiveSlug.startsWith("lh-")) {
      return { space_name: "Logistics Hub", subproject: "Logistics Hub" };
    }

    // AI Drama Studio
    if (
      effectiveSlug === "ai-drama-studio" ||
      effectiveSlug.startsWith("drama-studio") ||
      effectiveSlug === "agent-dood-reels"
    ) {
      return {
        space_name: "AI Drama Studio",
        subproject: effectiveSlug === "agent-dood-reels" ? "Agent Dood Reels" : "AI Drama Studio",
      };
    }

    // Civil Engineering slugs
    if (/(?:^|-)(?:cele|steeldes|rca|civil|structural)(?:-|$)/.test(effectiveSlug)) {
      return { space_name: "Civil Engineering", subproject: toTitleCaseSlug(effectiveSlug) };
    }

    // Leadership & Organizations slugs
    if (/(?:^|-)(?:hau-usc|angelite|student-council|usc)(?:-|$)/.test(effectiveSlug)) {
      return { space_name: "Leadership & Organizations", subproject: toTitleCaseSlug(effectiveSlug) };
    }

    // Finance slugs
    if (/(?:^|-)(?:finance|budget|accounting|invoice|tax)(?:-|$)/.test(effectiveSlug)) {
      return { space_name: "Finance", subproject: toTitleCaseSlug(effectiveSlug) };
    }

    // Personal slugs
    if (/(?:^|-)(?:journal|workout|fitness|personal|daily-log)(?:-|$)/.test(effectiveSlug)) {
      return { space_name: "Personal Life", subproject: toTitleCaseSlug(effectiveSlug) };
    }
  }

  // Raw slug fallback for non-slug cwd markers (e.g. a100-test-1 -> Astral Ecosystem, 03-production/shots -> AI Drama Studio)
  const rawCwdLow = (input.cwd ?? "").replace(/\\/g, "/").toLowerCase();
  const rawSlugLow = rawSlug ?? "";
  if (rawSlugLow.startsWith("a100-test") || /(?:^|\/)a100-test/.test(rawCwdLow)) {
    return { space_name: "Astral Ecosystem", subproject: "Astral Core" };
  }
  if (
    rawSlugLow === "03-production" ||
    rawSlugLow === "shots" ||
    /(?:^|\/)(?:03-production|shots)(?:\/|$)/.test(rawCwdLow)
  ) {
    return { space_name: "AI Drama Studio", subproject: "AI Drama Studio" };
  }

  // 2. Content/title/tag deterministic domain classification
  const tagText = (input.tags ?? []).join(" ");
  const sample = `${tagText} ${input.title ?? ""} ${(input.content ?? "").slice(0, 600)}`;

  if (/\b(?:agent\s*dood|drama\s*studio|03-production)\b/i.test(sample)) {
    return { space_name: "AI Drama Studio", subproject: "AI Drama Studio" };
  }
  if (CIVIL_RE.test(sample)) {
    return { space_name: "Civil Engineering", subproject: effectiveSlug ? toTitleCaseSlug(effectiveSlug) : null };
  }
  if (LEADERSHIP_RE.test(sample)) {
    return { space_name: "Leadership & Organizations", subproject: effectiveSlug ? toTitleCaseSlug(effectiveSlug) : null };
  }
  if (FINANCE_RE.test(sample)) {
    return { space_name: "Finance", subproject: effectiveSlug ? toTitleCaseSlug(effectiveSlug) : null };
  }
  if (PERSONAL_RE.test(sample)) {
    return { space_name: "Personal Life", subproject: effectiveSlug ? toTitleCaseSlug(effectiveSlug) : null };
  }
  if (
    RESEARCH_RE.test(sample) ||
    (input.shelf === "kept" && (input.tags ?? []).some((t) => t.toLowerCase() === "research"))
  ) {
    return { space_name: "Research & Innovation", subproject: effectiveSlug ? toTitleCaseSlug(effectiveSlug) : null };
  }

  // Bare user home path with no domain signals -> Personal Life vs Unsorted (prompt says Unsorted for unmatched/junk)
  return {
    space_name: "Unsorted",
    subproject: null,
  };
}
