import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, type Dirent } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { scrubHandoffText } from "./handoff.js";
import { defaultAiSessionsDir, resolveAstralSibling } from "./ingest/adapters/index.js";

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "worktrees",
  "target",
  ".obsidian",
  ".next",
  "build",
  "coverage",
  "00-Inbox",
  "01-Projects",
  "02-Areas",
  "03-Resources",
  "04-Archives",
]);

const ENTRY_CANDIDATES = [
  "package.json",
  "Cargo.toml",
  "README.md",
  "src/cli.ts",
  "src/index.ts",
  "src/main.ts",
  "src/main.rs",
  "src/lib.rs",
  "src/server.ts",
  "src-tauri/src/main.rs",
  "src-tauri/src/lib.rs",
  "wrangler.toml",
  "wrangler.jsonc",
];

const SRC_DIR_NAMES = ["src", "src-tauri", "packages", "apps", "contracts", "worker", "workers", "mcp", "scripts"];
const TEST_DIR_NAMES = ["tests", "test", "__tests__", "e2e"];

const MAX_MD_BYTES = 3584;
const MAX_JSON_BYTES = 4096;

export interface WorkspaceRepoEntry {
  name: string;
  role: string;
  entries: string[];
  src_dirs: string[];
  test_dirs: string[];
  top_files: number;
}

export interface WorkspaceIndexPayload {
  schema_version: "1.0.0";
  generated_at: string;
  repos: WorkspaceRepoEntry[];
}

export interface WorkspaceIndexResult {
  md_path: string;
  md_bytes: number;
  json_path: string | null;
  json_bytes: number;
  repo_count: number;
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

function capUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffix = "\n...(truncated)\n";
  let cut = text.slice(0, Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8")));
  while (cut.length > 0 && Buffer.byteLength(cut + suffix, "utf8") > maxBytes) {
    cut = cut.slice(0, -16);
  }
  return cut + suffix;
}

function inferRole(dirPath: string, name: string): string {
  const pkgPath = join(dirPath, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { description?: unknown };
      if (typeof pkg.description === "string" && pkg.description.trim()) {
        return scrubHandoffText(pkg.description).slice(0, 56);
      }
    } catch {
      // ignore invalid package.json
    }
  }
  const cargoPath = join(dirPath, "Cargo.toml");
  if (existsSync(cargoPath)) {
    try {
      const raw = readFileSync(cargoPath, "utf8");
      const m = raw.match(/^\s*description\s*=\s*"([^"]+)"/m);
      if (m?.[1]) return scrubHandoffText(m[1]).slice(0, 56);
      return "Rust crate/app";
    } catch {
      // ignore
    }
  }
  if (existsSync(join(dirPath, "handoffs")) || name === "ai-sessions") return "Session state, handoffs & digests";
  if (existsSync(join(dirPath, "mcp")) || name === "contracts") return "Shared schemas & contracts";
  return "workspace folder";
}

function scanRepo(dirPath: string, name: string): WorkspaceRepoEntry {
  let topFiles = 0;
  let childDirs = new Set<string>();
  try {
    for (const e of readdirSync(dirPath, { withFileTypes: true })) {
      if (SKIP_DIRS.has(e.name)) continue;
      if (e.isDirectory()) childDirs.add(e.name);
      else if (e.isFile()) topFiles++;
    }
  } catch {
    // unreadable folder
  }

  const entries = ENTRY_CANDIDATES.filter((rel) => existsSync(join(dirPath, rel))).slice(0, 4);
  const srcDirs = SRC_DIR_NAMES.filter((d) => childDirs.has(d));
  const testDirs = TEST_DIR_NAMES.filter((d) => childDirs.has(d));

  return {
    name,
    role: inferRole(dirPath, name),
    entries,
    src_dirs: srcDirs,
    test_dirs: testDirs,
    top_files: topFiles,
  };
}

export function buildWorkspaceIndex(options?: {
  rootDir?: string;
  vaultDir?: string | null;
}): WorkspaceIndexPayload {
  const rootDir = resolve(options?.rootDir ?? resolveAstralSibling(""));
  const repos: WorkspaceRepoEntry[] = [];

  if (existsSync(rootDir)) {
    let entries: Dirent[] = [];
    try {
      entries = readdirSync(rootDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
      repos.push(scanRepo(join(rootDir, entry.name), entry.name));
    }
  }

  return {
    schema_version: "1.0.0",
    generated_at: new Date().toISOString().slice(0, 16) + "Z",
    repos,
  };
}

function formatMarkdown(payload: WorkspaceIndexPayload): string {
  const lines = [
    "# Astral Workspace Index",
    `Generated: ${payload.generated_at} | Folders: ${payload.repos.length}`,
    "",
    "| Folder | Role | Entries | Dirs (src / test) | Files |",
    "|---|---|---|---|---:|",
    ...payload.repos.map((r) => {
      const dirs = [r.src_dirs.join(",") || "-", r.test_dirs.join(",") || "-"].join(" / ");
      return `| ${r.name} | ${r.role} | ${r.entries.join(", ") || "-"} | ${dirs} | ${r.top_files} |`;
    }),
    "",
  ];
  return capUtf8(lines.join("\n"), MAX_MD_BYTES);
}

function formatCompactJson(payload: WorkspaceIndexPayload): string {
  let repos = payload.repos.map((r) => ({ ...r }));
  let out = JSON.stringify({ ...payload, repos }, null, 2) + "\n";
  if (Buffer.byteLength(out, "utf8") <= MAX_JSON_BYTES) return out;

  // Progressively trim optional detail while keeping valid JSON <= 4 KB
  repos = repos.map((r) => ({ ...r, role: r.role.slice(0, 32), entries: r.entries.slice(0, 2) }));
  out = JSON.stringify({ ...payload, repos }) + "\n";
  while (Buffer.byteLength(out, "utf8") > MAX_JSON_BYTES && repos.length > 0) {
    repos.pop();
    out = JSON.stringify({ ...payload, repos }) + "\n";
  }
  return out;
}

export function writeWorkspaceIndex(options?: {
  rootDir?: string;
  outDir?: string;
  vaultDir?: string | null;
}): WorkspaceIndexResult {
  const payload = buildWorkspaceIndex({ rootDir: options?.rootDir, vaultDir: options?.vaultDir });
  const mdDir = options?.outDir ?? join(defaultAiSessionsDir(), "digests");
  const mdPath = join(mdDir, "workspace-index.md");
  const md = formatMarkdown(payload);
  atomicWrite(mdPath, md);

  let jsonPath: string | null = null;
  let jsonBytes = 0;
  if (options?.vaultDir) {
    jsonPath = join(resolve(options.vaultDir), "_astral", "context", "WORKSPACE_INDEX.json");
    const json = formatCompactJson(payload);
    atomicWrite(jsonPath, json);
    jsonBytes = Buffer.byteLength(json, "utf8");
  }

  return {
    md_path: mdPath,
    md_bytes: Buffer.byteLength(md, "utf8"),
    json_path: jsonPath,
    json_bytes: jsonBytes,
    repo_count: payload.repos.length,
  };
}
