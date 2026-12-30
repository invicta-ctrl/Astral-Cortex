import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, win32 } from "node:path";
import type { CortexIndex } from "./index/sqlite.js";
import { defaultAiSessionsDir, normalizeSlug } from "./ingest/adapters/index.js";
import { scrubSecrets } from "./ingest/scrubber.js";

export const OWNER_SLOTS = [
  "claude-1",
  "claude-2",
  "agy",
  "duet-1",
  "duet-2",
  "gemini-web",
  "unlocked",
] as const;

export type OwnerSlot = (typeof OWNER_SLOTS)[number];

export interface HandoffCheckpoint {
  project_slug: string;
  updated_at: string;
  owner_slot: OwnerSlot;
  lock_expires_at: string | null;
  branch: string;
  head_sha: string;
  worktrees: string[];
  sync_status: string;
  accepted_decisions: string[];
  last_verified: string;
  open_blockers: string[];
  next_exact_action: string;
}

const VALID_SLOTS = new Set<string>(OWNER_SLOTS);
const MAX_SHOW_BYTES = 1536;
const MAX_PACK_BYTES = 1950;
const MAX_LIST_ITEMS = 5;
const DEFAULT_TTL_HOURS = 4;

const WIN_PATH_RE = /[A-Za-z]:\\[^\s"'`,;)\]]+/g;
const WIN_SLASH_PATH_RE = /[A-Za-z]:\/[^\s"'`,;)\]]+/g;
const UNC_PATH_RE = /\\\\[^\s"'`,;)\]]+/g;
const POSIX_HOME_RE = /\/(?:Users|home)\/[^\s"'`,;)\]]+/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

export function defaultHandoffsDir(): string {
  return join(defaultAiSessionsDir(), "handoffs");
}

export function validateOwnerSlot(raw: string): OwnerSlot {
  const clean = raw.trim().toLowerCase();
  if (!VALID_SLOTS.has(clean)) {
    throw new Error(`Invalid owner slot "${raw}". Expected: ${OWNER_SLOTS.join("|")}`);
  }
  return clean as OwnerSlot;
}

function requireProjectSlug(raw: string): string {
  const slug = normalizeSlug(raw);
  if (!slug) throw new Error(`Invalid project slug: "${raw}"`);
  return slug;
}

/** Scrubs secrets, tokens, emails, and all local user file paths so text is safe for external paste. */
export function scrubHandoffText(text: string): string {
  return scrubSecrets(text).scrubbed
    .replace(WIN_PATH_RE, "[path]")
    .replace(WIN_SLASH_PATH_RE, "[path]")
    .replace(UNC_PATH_RE, "[path]")
    .replace(POSIX_HOME_RE, "[path]")
    .replace(EMAIL_RE, "[email]")
    .replace(/\s+/g, " ")
    .trim();
}

function scrubField(text: string, maxLen = 200): string {
  return scrubSecrets(text).scrubbed.replace(/\s+/g, " ").trim().slice(0, maxLen);
}

function sanitizeWorktrees(raw: string[] | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const clean = win32.basename(item.trim().replace(/[\\/]+$/, "")); // win32 splits on both / and \, on any OS
    if (!clean || clean === "." || clean === "..") continue;
    const safe = scrubField(clean, 48).replace(/[^a-zA-Z0-9._-]/g, "-");
    if (!safe || seen.has(safe)) continue;
    seen.add(safe);
    out.push(safe);
  }
  return out.slice(0, 8);
}

function capUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffix = "\n...(truncated)\n";
  let end = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
  let cut = text.slice(0, end);
  while (cut.length > 0 && Buffer.byteLength(cut + suffix, "utf8") > maxBytes) {
    cut = cut.slice(0, -16);
  }
  return cut + suffix;
}

function atomicWrite(destPath: string, content: string): void {
  mkdirSync(dirname(destPath), { recursive: true });
  const tmp = `${destPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, content, "utf8");
    renameSync(tmp, destPath);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function handoffFilePath(projectSlug: string, dir = defaultHandoffsDir()): string {
  return join(dir, `${requireProjectSlug(projectSlug)}.json`);
}

export function isLockActive(cp: HandoffCheckpoint, nowMs = Date.now()): boolean {
  if (cp.owner_slot === "unlocked" || !cp.lock_expires_at) return false;
  const exp = Date.parse(cp.lock_expires_at);
  return Number.isFinite(exp) && exp > nowMs;
}

export function readHandoff(projectSlug: string, dir = defaultHandoffsDir()): HandoffCheckpoint | null {
  const filePath = handoffFilePath(projectSlug, dir);
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as HandoffCheckpoint;
    if (!parsed || typeof parsed.project_slug !== "string") return null;
    return parsed;
  } catch {
    return null;
  }
}

export function listHandoffs(dir = defaultHandoffsDir()): HandoffCheckpoint[] {
  if (!existsSync(dir)) return [];
  const out: HandoffCheckpoint[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(dir, entry.name), "utf8")) as HandoffCheckpoint;
      if (parsed && typeof parsed.project_slug === "string") out.push(parsed);
    } catch {
      // Skip malformed checkpoint file
    }
  }
  return out.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}

function emptyCheckpoint(projectSlug: string, nowIso: string): HandoffCheckpoint {
  return {
    project_slug: projectSlug,
    updated_at: nowIso,
    owner_slot: "unlocked",
    lock_expires_at: null,
    branch: "unknown",
    head_sha: "unknown",
    worktrees: [],
    sync_status: "unknown",
    accepted_decisions: [],
    last_verified: "none",
    open_blockers: [],
    next_exact_action: "none",
  };
}

function assertLockOwnedOrExpired(
  existing: HandoffCheckpoint | null,
  owner: OwnerSlot,
  force: boolean,
  nowMs: number,
): void {
  if (!existing || force) return;
  if (isLockActive(existing, nowMs) && existing.owner_slot !== owner) {
    throw new Error(
      `Lock collision on "${existing.project_slug}": active lock held by "${existing.owner_slot}" until ${existing.lock_expires_at}. Pass --force to override.`,
    );
  }
}

function writeCheckpoint(cp: HandoffCheckpoint, dir: string): HandoffCheckpoint {
  const clean: HandoffCheckpoint = {
    project_slug: requireProjectSlug(cp.project_slug),
    updated_at: cp.updated_at,
    owner_slot: validateOwnerSlot(cp.owner_slot),
    lock_expires_at: cp.owner_slot === "unlocked" ? null : cp.lock_expires_at,
    branch: scrubField(cp.branch, 80),
    head_sha: scrubField(cp.head_sha, 64),
    worktrees: sanitizeWorktrees(cp.worktrees),
    sync_status: scrubField(cp.sync_status, 100),
    accepted_decisions: cp.accepted_decisions.slice(0, MAX_LIST_ITEMS).map((d) => scrubField(d, 160)).filter(Boolean),
    last_verified: scrubField(cp.last_verified, 160),
    open_blockers: cp.open_blockers.slice(0, MAX_LIST_ITEMS).map((b) => scrubField(b, 160)).filter(Boolean),
    next_exact_action: scrubField(cp.next_exact_action, 200),
  };
  atomicWrite(handoffFilePath(clean.project_slug, dir), JSON.stringify(clean, null, 2) + "\n");
  return clean;
}

function withHandoffLock<T>(slug: string, dir: string, fn: () => T): T {
  mkdirSync(dir, { recursive: true });
  const lockPath = join(dir, `${slug}.lock`);
  const deadline = Date.now() + 10_000;
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  let acquired = false;
  while (!acquired) {
    try {
      const fd = openSync(lockPath, "wx");
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }), "utf8");
      } finally {
        closeSync(fd);
      }
      acquired = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
      try {
        const st = statSync(lockPath);
        let dead = Date.now() - st.mtimeMs > 30_000;
        if (!dead) {
          const raw = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: unknown };
          if (typeof raw.pid === "number" && raw.pid > 0) {
            try { process.kill(raw.pid, 0); } catch (e) {
              if ((e as NodeJS.ErrnoException)?.code !== "EPERM") dead = true;
            }
          } else {
            dead = true;
          }
        }
        if (dead) {
          rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for handoff lock: ${lockPath}`);
      }
      Atomics.wait(sleepBuf, 0, 0, 15);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lockPath, { force: true });
  }
}

function scrubCheckpoint(cp: HandoffCheckpoint): HandoffCheckpoint {
  return {
    project_slug: scrubHandoffText(cp.project_slug),
    updated_at: scrubHandoffText(cp.updated_at),
    owner_slot: scrubHandoffText(cp.owner_slot) as OwnerSlot,
    lock_expires_at: cp.lock_expires_at ? scrubHandoffText(cp.lock_expires_at) : null,
    branch: scrubHandoffText(cp.branch),
    head_sha: scrubHandoffText(cp.head_sha),
    worktrees: cp.worktrees.map((w) => scrubHandoffText(w)),
    sync_status: scrubHandoffText(cp.sync_status),
    accepted_decisions: cp.accepted_decisions.map((d) => scrubHandoffText(d)),
    last_verified: scrubHandoffText(cp.last_verified),
    open_blockers: cp.open_blockers.map((b) => scrubHandoffText(b)),
    next_exact_action: scrubHandoffText(cp.next_exact_action),
  };
}

export function claimHandoff(input: {
  project: string;
  owner: string;
  ttlHours?: number;
  force?: boolean;
  dir?: string;
  nowMs?: number;
}): HandoffCheckpoint {
  const dir = input.dir ?? defaultHandoffsDir();
  const slug = requireProjectSlug(input.project);
  const owner = validateOwnerSlot(input.owner);
  const nowMs = input.nowMs ?? Date.now();
  const ttlHours = input.ttlHours !== undefined && Number.isFinite(input.ttlHours) && input.ttlHours > 0
    ? input.ttlHours
    : DEFAULT_TTL_HOURS;
  const nowIso = new Date(nowMs).toISOString();
  return withHandoffLock(slug, dir, () => {
    const existing = readHandoff(slug, dir);
    assertLockOwnedOrExpired(existing, owner, Boolean(input.force), nowMs);

    const next: HandoffCheckpoint = {
      ...(existing ?? emptyCheckpoint(slug, nowIso)),
      project_slug: slug,
      updated_at: nowIso,
      owner_slot: owner,
      lock_expires_at: owner === "unlocked" ? null : new Date(nowMs + ttlHours * 3_600_000).toISOString(),
    };
    return writeCheckpoint(next, dir);
  });
}

export function setHandoff(input: {
  project: string;
  owner: string;
  branch: string;
  head: string;
  next: string;
  sync?: string;
  verified?: string;
  decisions?: string[];
  blockers?: string[];
  worktrees?: string[];
  ttlHours?: number;
  force?: boolean;
  dir?: string;
  nowMs?: number;
}): HandoffCheckpoint {
  const dir = input.dir ?? defaultHandoffsDir();
  const slug = requireProjectSlug(input.project);
  const owner = validateOwnerSlot(input.owner);
  const nowMs = input.nowMs ?? Date.now();
  const ttlHours = input.ttlHours !== undefined && Number.isFinite(input.ttlHours) && input.ttlHours > 0
    ? input.ttlHours
    : DEFAULT_TTL_HOURS;
  const nowIso = new Date(nowMs).toISOString();
  return withHandoffLock(slug, dir, () => {
    const existing = readHandoff(slug, dir);
    assertLockOwnedOrExpired(existing, owner, Boolean(input.force), nowMs);

    const base = existing ?? emptyCheckpoint(slug, nowIso);
    const lockExpires = owner === "unlocked"
      ? null
      : existing && existing.owner_slot === owner && isLockActive(existing, nowMs)
        ? existing.lock_expires_at
        : new Date(nowMs + ttlHours * 3_600_000).toISOString();

    const updated: HandoffCheckpoint = {
      project_slug: slug,
      updated_at: nowIso,
      owner_slot: owner,
      lock_expires_at: lockExpires,
      branch: input.branch,
      head_sha: input.head,
      worktrees: input.worktrees ?? base.worktrees,
      sync_status: input.sync ?? base.sync_status,
      accepted_decisions: input.decisions ?? base.accepted_decisions,
      last_verified: input.verified ?? base.last_verified,
      open_blockers: input.blockers ?? base.open_blockers,
      next_exact_action: input.next,
    };
    return writeCheckpoint(updated, dir);
  });
}

export function releaseHandoff(input: {
  project: string;
  owner: string;
  force?: boolean;
  dir?: string;
  nowMs?: number;
}): HandoffCheckpoint {
  const dir = input.dir ?? defaultHandoffsDir();
  const slug = requireProjectSlug(input.project);
  const owner = validateOwnerSlot(input.owner);
  const nowMs = input.nowMs ?? Date.now();
  return withHandoffLock(slug, dir, () => {
    const existing = readHandoff(slug, dir);
    assertLockOwnedOrExpired(existing, owner, Boolean(input.force), nowMs);

    const nowIso = new Date(nowMs).toISOString();
    const next: HandoffCheckpoint = {
      ...(existing ?? emptyCheckpoint(slug, nowIso)),
      project_slug: slug,
      updated_at: nowIso,
      owner_slot: "unlocked",
      lock_expires_at: null,
    };
    return writeCheckpoint(next, dir);
  });
}

function renderCheckpointMd(cp: HandoffCheckpoint, scrubPaths: boolean): string {
  const fmt = (s: string) => (scrubPaths ? scrubHandoffText(s) : scrubSecrets(s).scrubbed);
  const lockState = cp.owner_slot === "unlocked"
    ? "unlocked"
    : `${cp.owner_slot} (exp ${cp.lock_expires_at ?? "none"})`;
  const lines = [
    `## ${cp.project_slug}`,
    `- owner: ${lockState} | updated: ${cp.updated_at.slice(0, 16)}Z`,
    `- git: ${fmt(cp.branch)} @ ${fmt(cp.head_sha)} | sync: ${fmt(cp.sync_status)}`,
    ...(cp.worktrees.length > 0 ? [`- worktrees: ${cp.worktrees.join(", ")}`] : []),
    `- verified: ${fmt(cp.last_verified)}`,
    ...(cp.accepted_decisions.length > 0 ? [`- decisions: ${cp.accepted_decisions.map(fmt).join("; ")}`] : []),
    ...(cp.open_blockers.length > 0 ? [`- blockers: ${cp.open_blockers.map(fmt).join("; ")}`] : []),
    `- next: ${fmt(cp.next_exact_action)}`,
  ];
  return lines.join("\n");
}

export function showHandoff(options?: {
  project?: string;
  format?: "md" | "json";
  dir?: string;
  index?: CortexIndex;
}): {
  format: "md" | "json";
  text: string;
  bytes: number;
  checkpoints: HandoffCheckpoint[];
  snippets: Array<{ engram_id: string; author_role: string; created_at: string; snippet: string }>;
} {
  const dir = options?.dir ?? defaultHandoffsDir();
  const format = options?.format ?? "md";
  const slug = options?.project ? requireProjectSlug(options.project) : undefined;
  const checkpoints = slug
    ? [readHandoff(slug, dir)].filter((x): x is HandoffCheckpoint => x !== null)
    : listHandoffs(dir);
  const snippets = options?.index
    ? options.index.listRecentSavedSnippets(slug ?? null, 5).map((s) => ({
        engram_id: s.engram_id,
        author_role: s.author_role,
        created_at: s.created_at,
        snippet: scrubHandoffText(s.snippet).slice(0, 80),
      }))
    : [];

  let text: string;
  if (format === "json") {
    let trimmedSnippets = [...snippets];
    let trimmedCheckpoints = checkpoints.map(scrubCheckpoint);
    text = JSON.stringify({ checkpoints: trimmedCheckpoints, snippets: trimmedSnippets }, null, 2) + "\n";
    while (Buffer.byteLength(text, "utf8") > MAX_SHOW_BYTES && trimmedSnippets.length > 0) {
      trimmedSnippets = trimmedSnippets.slice(0, -1);
      text = JSON.stringify({ checkpoints: trimmedCheckpoints, snippets: trimmedSnippets }, null, 2) + "\n";
    }
    while (Buffer.byteLength(text, "utf8") > MAX_SHOW_BYTES && trimmedCheckpoints.length > 1) {
      trimmedCheckpoints = trimmedCheckpoints.slice(0, -1);
      text = JSON.stringify({ checkpoints: trimmedCheckpoints, snippets: trimmedSnippets }, null, 2) + "\n";
    }
    if (Buffer.byteLength(text, "utf8") > MAX_SHOW_BYTES) {
      text = JSON.stringify({
        checkpoints: trimmedCheckpoints.slice(0, 1).map((c) => ({
          project_slug: scrubHandoffText(c.project_slug),
          owner_slot: scrubHandoffText(c.owner_slot),
          next_exact_action: scrubHandoffText(c.next_exact_action).slice(0, 120),
        })),
        snippets: [],
      }) + "\n";
    }
  } else {
    const parts: string[] = ["# Handoff Checkpoint"];
    if (checkpoints.length === 0) {
      parts.push("No handoff checkpoints recorded.");
    } else {
      for (const cp of checkpoints) {
        parts.push("", renderCheckpointMd(cp, true));
      }
    }
    if (snippets.length > 0) {
      parts.push("", "### Recent Saved");
      for (const s of snippets) {
        parts.push(`- [${s.author_role}] ${s.created_at.slice(5, 16)}: ${s.snippet}`);
      }
    }
    text = capUtf8(parts.join("\n") + "\n", MAX_SHOW_BYTES);
  }

  return { format, text, bytes: Buffer.byteLength(text, "utf8"), checkpoints, snippets };
}

export function packHandoffs(options?: {
  project?: string;
  outPath?: string;
  dir?: string;
}): { out_path: string; bytes: number; projects: string[] } {
  const dir = options?.dir ?? defaultHandoffsDir();
  const outPath = options?.outPath ?? join(defaultAiSessionsDir(), "digests", "handoff-pack.md");
  const slug = options?.project ? requireProjectSlug(options.project) : undefined;
  const checkpoints = slug
    ? [readHandoff(slug, dir)].filter((x): x is HandoffCheckpoint => x !== null)
    : listHandoffs(dir);

  const lines = [
    "# Astral Handoff Pack",
    `Generated: ${new Date().toISOString().slice(0, 16)}Z | Projects: ${checkpoints.length}`,
    "",
  ];
  if (checkpoints.length === 0) {
    lines.push("No active project handoffs.");
  } else {
    for (const cp of checkpoints) {
      lines.push(renderCheckpointMd(cp, true), "");
    }
  }

  // Final whole-document scrub guarantees zero leaked paths, emails, keys, or tokens
  const scrubbed = scrubSecrets(lines.join("\n")).scrubbed
    .replace(WIN_PATH_RE, "[path]")
    .replace(WIN_SLASH_PATH_RE, "[path]")
    .replace(UNC_PATH_RE, "[path]")
    .replace(POSIX_HOME_RE, "[path]")
    .replace(EMAIL_RE, "[email]");
  const finalMd = capUtf8(scrubbed + (scrubbed.endsWith("\n") ? "" : "\n"), MAX_PACK_BYTES);
  atomicWrite(outPath, finalMd);
  return {
    out_path: outPath,
    bytes: Buffer.byteLength(finalMd, "utf8"),
    projects: checkpoints.map((c) => c.project_slug),
  };
}
