import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const BASE64_DATA_URI_RE = /data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]{64,}/gi;
const LONG_BASE64_RE = /\b[A-Za-z0-9+/]{256,}={0,2}\b/g;
const NOISE_ONLY_RE = /^(?:ok|okay|ack|ping|pong|heartbeat|keepalive|done|\.{1,3}|\s*)$/i;

/** Resolves a sibling path next to the astral-cortex repository root dynamically (works from src/ and dist/src/). */
export function resolveAstralSibling(relativePath: string): string {
  let cur = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    const pkgPath = join(cur, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: string };
        if (pkg.name === "astral-cortex") {
          return resolve(dirname(cur), relativePath);
        }
      } catch {
        // continue walking up
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return resolve(process.cwd(), "..", relativePath);
}

interface RouterProjectEntry {
  slug?: string;
  path?: string;
  paths?: string[];
}

let cachedProjects: Array<{ slug: string; normPath: string }> | null = null;
let cachedProjectsPath: string | null = null;

function normalizePathKey(p: string): string {
  return resolve(p).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function loadRouterProjects(projectsJsonPath?: string): Array<{ slug: string; normPath: string }> {
  const candidates = [
    projectsJsonPath,
    process.env.ASTRAL_PROJECTS_JSON,
    resolveAstralSibling(join("router", "data", "projects.json")),
  ].filter((p): p is string => Boolean(p));

  const target = candidates.find((p) => existsSync(p)) ?? null;
  if (!target) return [];
  if (cachedProjects && cachedProjectsPath === target) return cachedProjects;

  try {
    const raw = JSON.parse(readFileSync(target, "utf8")) as unknown;
    const list: RouterProjectEntry[] = Array.isArray(raw)
      ? raw
      : (raw && typeof raw === "object" && Array.isArray((raw as { projects?: unknown }).projects))
        ? (raw as { projects: RouterProjectEntry[] }).projects
        : [];
    const entries: Array<{ slug: string; normPath: string }> = [];
    for (const item of list) {
      if (!item?.slug) continue;
      const slug = normalizeSlug(item.slug);
      if (!slug) continue;
      const paths = [item.path, ...(item.paths ?? [])].filter((p): p is string => typeof p === "string" && p.length > 0);
      for (const p of paths) {
        entries.push({ slug, normPath: normalizePathKey(p) });
      }
    }
    // Longest paths first for most-specific prefix match
    entries.sort((a, b) => b.normPath.length - a.normPath.length);
    cachedProjects = entries;
    cachedProjectsPath = target;
    return entries;
  } catch {
    return [];
  }
}

export function normalizeSlug(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");
  return SLUG_RE.test(cleaned) ? cleaned : null;
}

export function deriveProjectSlug(cwd?: string | null, projectsJsonPath?: string): string | null {
  if (!cwd || !cwd.trim()) return null;
  const norm = normalizePathKey(cwd);
  for (const entry of loadRouterProjects(projectsJsonPath)) {
    if (norm === entry.normPath || norm.startsWith(`${entry.normPath}/`)) {
      return entry.slug;
    }
  }
  const base = basename(cwd.replace(/[\\/]+$/, ""));
  return normalizeSlug(base);
}

export function shortSessionTag(sessionId: string): string {
  const clean = sessionId
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  return `session:${clean || "unknown"}`;
}

export function sourceTag(sourceApp: string): string {
  const clean = sourceApp
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return `source:${clean || "local"}`;
}

export function normalizeTags(tags: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of tags) {
    const t = raw.trim().slice(0, 64);
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

export function stripBase64AndBinary(text: string): string {
  return text
    .replace(BASE64_DATA_URI_RE, "[omitted-base64]")
    .replace(LONG_BASE64_RE, "[omitted-base64]");
}

export function stripXmlEnvelopes(text: string): string {
  let out = text;
  // Extract inner <USER_REQUEST> if present
  const userReq = out.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  if (userReq && userReq[1]) {
    out = userReq[1];
  } else {
    out = out
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
      .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, "")
      .replace(/<\/?USER_REQUEST>/gi, "");
  }
  return stripBase64AndBinary(out).trim();
}

export function isNoiseMessage(text: string | null | undefined): boolean {
  if (!text) return true;
  const trimmed = text.trim();
  if (trimmed.length < 2) return true;
  if (NOISE_ONLY_RE.test(trimmed)) return true;
  return false;
}

export function formatToolSummary(name: string, targetOrExit?: string): string {
  const cleanName = name.replace(/\s+/g, " ").trim().slice(0, 64) || "tool";
  const cleanDetail = (targetOrExit ?? "").replace(/\s+/g, " ").trim();
  const line = cleanDetail ? `[Tool: ${cleanName} ${cleanDetail}]` : `[Tool: ${cleanName}]`;
  return line.length <= 240 ? line : `${line.slice(0, 237)}...`;
}

export function capOtherContent(text: string): string {
  const clean = stripBase64AndBinary(text).replace(/\r\n/g, "\n").trim();
  return clean.length <= 500 ? clean : `${clean.slice(0, 497)}...`;
}

export function toIsoTimestamp(value: unknown, fallbackMs: number): string {
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value);
    if (!Number.isNaN(ms)) return new Date(ms).toISOString();
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    return new Date(ms).toISOString();
  }
  return new Date(fallbackMs).toISOString();
}
