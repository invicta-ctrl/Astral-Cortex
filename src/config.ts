import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { CortexConfig, HomeSource, RouterMode } from "./types.js";

function parseRouterMode(raw: string | undefined): RouterMode {
  if (raw === "off" || raw === "local" || raw === "auto") return raw;
  return "auto";
}

function astralLocalDir(): string {
  const localAppData = process.env.LOCALAPPDATA ?? join(process.env.USERPROFILE ?? process.cwd(), ".local", "share");
  return resolve(localAppData, "Astral");
}

export function defaultHomeDir(): string {
  return join(astralLocalDir(), "Cortex");
}

/** Machine-local runtime SQLite path, strictly outside any synced Markdown vault. */
export function defaultRuntimeDbPath(): string {
  return join(astralLocalDir(), "Runtime", "cortex.sqlite");
}

/** Guard ensuring the live SQLite index is never placed inside a synced Markdown vault. */
export function assertDbOutsideVault(dbPath: string, vaultDir: string | null): void {
  if (!vaultDir) return;
  const norm = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
  const v = norm(vaultDir);
  const d = norm(dbPath);
  const sep = process.platform === "win32" ? "\\" : "/";
  if (d === v || d.startsWith(v + sep)) {
    throw new Error(`cortex.sqlite (${dbPath}) must stay strictly outside the synced vault (${vaultDir}).`);
  }
}

/** Machine-local pointer to the records folder. It lives outside that folder, so it survives a move. */
export function settingsPath(): string {
  return join(astralLocalDir(), "cortex-settings.json");
}

export function readSavedHome(): string | null {
  const file = settingsPath();
  if (!existsSync(file)) return null;
  let home: unknown;
  try {
    home = (JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as { home?: unknown }).home;
  } catch {
    home = undefined;
  }
  // Never fall back to the default folder here: that would silently start a second set of records.
  if (typeof home !== "string" || !home) {
    throw new Error(`Cannot read the Cortex folder setting in ${file}. Fix it with: cortex home use <folder>`);
  }
  return resolve(home);
}

export function writeSavedHome(homeDir: string): void {
  const file = settingsPath();
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ home: resolve(homeDir) }, null, 2) + "\n", "utf8");
  renameSync(tmp, file);
}

export function sameFolder(a: string, b: string): boolean {
  const norm = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
  return norm(a) === norm(b);
}

/**
 * The search index always stays on this machine, never beside the records: the records folder can be
 * a Markdown vault or a synced folder. Each records folder gets its own index file.
 */
export function defaultDbPath(homeDir: string): string {
  const indexDir = join(defaultHomeDir(), "index");
  if (sameFolder(homeDir, defaultHomeDir())) return join(indexDir, "cortex.sqlite");
  const key = process.platform === "win32" ? resolve(homeDir).toLowerCase() : resolve(homeDir);
  return join(indexDir, createHash("sha256").update(key).digest("hex").slice(0, 16), "cortex.sqlite");
}

function resolveHome(override: string | undefined): { homeDir: string; homeSource: HomeSource } {
  if (override) return { homeDir: resolve(override), homeSource: "override" };
  if (process.env.ASTRAL_CORTEX_HOME) return { homeDir: resolve(process.env.ASTRAL_CORTEX_HOME), homeSource: "environment" };
  const saved = readSavedHome();
  if (saved) return { homeDir: saved, homeSource: "setting" };
  return { homeDir: defaultHomeDir(), homeSource: "default" };
}

export function resolveCortexConfig(overrides?: Partial<CortexConfig>): CortexConfig {
  const { homeDir, homeSource } = resolveHome(overrides?.homeDir);
  const ledgerDir = resolve(overrides?.ledgerDir ?? join(homeDir, "ledger"));
  const proofsDir = resolve(overrides?.proofsDir ?? join(homeDir, "proofs"));
  const dbPath = resolve(overrides?.dbPath ?? (process.env.ASTRAL_CORTEX_DB
    || (homeSource === "override" ? join(homeDir, "index", "cortex.sqlite") : defaultDbPath(homeDir))));
  const vaultDir = overrides?.vaultDir !== undefined
    ? (overrides.vaultDir ? resolve(overrides.vaultDir) : null)
    : (process.env.ASTRAL_CORTEX_VAULT ? resolve(process.env.ASTRAL_CORTEX_VAULT) : null);

  assertDbOutsideVault(dbPath, vaultDir);

  return {
    homeDir,
    homeSource,
    ledgerDir,
    proofsDir,
    dbPath,
    vaultDir,
    keyRef: overrides?.keyRef ?? process.env.ASTRAL_CORTEX_KEY_REF ?? null,
    routerMode: overrides?.routerMode ?? parseRouterMode(process.env.ASTRAL_ROUTER_MODE),
    bridgeNode: overrides?.bridgeNode ?? process.env.ASTRAL_BRIDGE_NODE ?? null,
    memoriaUrl: overrides?.memoriaUrl ?? process.env.ASTRAL_MEMORIA_URL ?? null,
  };
}

export function ensureCortexDirs(cfg: CortexConfig): void {
  if (cfg.homeSource === "setting" && !existsSync(cfg.homeDir)) {
    // A missing drive or renamed vault must not turn into an empty Cortex.
    throw new Error(`The Cortex folder ${cfg.homeDir} is not there. Reconnect or restore it, or choose another with: cortex home use <folder>`);
  }
  mkdirSync(cfg.homeDir, { recursive: true });
  mkdirSync(cfg.ledgerDir, { recursive: true });
  mkdirSync(cfg.proofsDir, { recursive: true });
  mkdirSync(resolve(cfg.dbPath, ".."), { recursive: true });
}

export interface VaultConfig {
  schema_version?: string;
  vault_name?: string;
  exclude_system_readmes?: boolean;
  exclude_frontmatter?: Record<string, string | boolean | number>;
  exclude_tags?: string[];
  exclude_folders?: string[];
  zones?: Record<string, string | string[]>;
  [key: string]: unknown;
}

/** Reads `<vaultDir>/99-System/Memoria/vault.json` read-only when present; returns null if absent or invalid. */
export function readVaultConfig(vaultDir: string): VaultConfig | null {
  const configPath = join(vaultDir, "99-System", "Memoria", "vault.json");
  if (!existsSync(configPath)) return null;
  try {
    const raw = readFileSync(configPath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as VaultConfig)
      : null;
  } catch {
    return null;
  }
}
