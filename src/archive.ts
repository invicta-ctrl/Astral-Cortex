import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import AdmZip from "adm-zip";
import { defaultDbPath, ensureCortexDirs, resolveCortexConfig, writeSavedHome } from "./config.js";
import {
  assertChainsValid, assertNotMoved, assertOutsideGit, isEmptyOrMissing, isInside, isNotRecordFile, listFiles, rebuildIndexFor,
} from "./home.js";
import { CortexIndex, type IndexState } from "./index/sqlite.js";
import { sha256Hex } from "./ledger/crypto.js";
import { PARTITION_FILES, PartitionedLedger, type ChainVerificationResult } from "./ledger/store.js";
import type { AuthorRole } from "./types.js";

const FORMAT = "astral-cortex-archive";
const MANIFEST = "manifest.json";
const STATE = "cortex/state.json";
/** adm-zip writes classic zip files, which stop at 65,535 entries and 4 GB. Stay well inside that. */
const MAX_FILES = 65_000;
const MAX_BYTES = 1_500_000_000;

type AtRest = "none" | "dpapi" | "aes256gcm";

interface ArchiveFile {
  path: string;
  size: number;
  sha256: string;
  modified_ms: number;
}

interface ArchiveManifest {
  format: typeof FORMAT;
  version: 1;
  created_at: string;
  at_rest: AtRest;
  partitions: Array<Pick<ChainVerificationResult, "author_role" | "count" | "redacted_count" | "head_hash">>;
  vault: { included: boolean; cortex_folder: string | null; empty_folders: string[]; skipped: string[]; original_path: string | null };
  files: ArchiveFile[];
}

const roles = Object.keys(PARTITION_FILES) as AuthorRole[];
const slashes = (p: string) => p.replaceAll("\\", "/");

function atRestOf(ledgerText: string[]): AtRest {
  const lines = ledgerText.flatMap((t) => t.split(/\r?\n/));
  if (lines.some((l) => l.startsWith("dpapi:"))) return "dpapi";
  return lines.some((l) => l.startsWith("aes256gcm:")) ? "aes256gcm" : "none";
}

function summarise(results: ChainVerificationResult[]): ArchiveManifest["partitions"] {
  return results.map(({ author_role, count, redacted_count, head_hash }) => ({ author_role, count, redacted_count, head_hash }));
}

export interface ExportReport {
  archive: string;
  bytes: number;
  files: number;
  records: number;
  vault_included: boolean;
  skipped: string[];
  warning: string | null;
}

/**
 * Writes one dated archive: the ledger and proofs, the index-only state as JSON, and optionally the whole vault.
 * It never contains a SQLite file, and it only gets its final name after it has been read back and checked.
 */
export function exportArchive(outDir: string, options: { vaultDir?: string | null } = {}): ExportReport {
  const cfg = resolveCortexConfig();
  assertNotMoved(cfg.homeDir);
  ensureCortexDirs(cfg);
  const out = resolve(outDir);
  const vault = options.vaultDir ? resolve(options.vaultDir) : null;
  if (vault && !(existsSync(vault) && statSync(vault).isDirectory())) throw new Error(`The vault ${vault} is not there.`);
  if (isInside(cfg.homeDir, out) || (vault && isInside(vault, out))) throw new Error("Choose an archive folder outside the Cortex folder and the vault.");
  assertOutsideGit(out);

  const zip = new AdmZip();
  const files: ArchiveFile[] = [];
  const skipped: string[] = [];
  let total = 0;
  const add = (path: string, bytes: Buffer, modifiedMs: number) => {
    total += bytes.length;
    if (files.length >= MAX_FILES || total > MAX_BYTES) throw new Error("This is too much for one archive (65,000 files or 1.5 GB).");
    zip.addFile(path, bytes);
    files.push({ path, size: bytes.length, sha256: sha256Hex(bytes), modified_ms: Math.round(modifiedMs) });
  };

  const ledger = new PartitionedLedger(cfg.ledgerDir, cfg.keyRef);
  const ledgerText: string[] = [];
  const checked: ChainVerificationResult[] = [];
  for (const rel of listFiles(cfg.homeDir, isNotRecordFile)) {
    const full = join(cfg.homeDir, rel);
    const bytes = readFileSync(full);
    const role = roles.find((r) => rel === `ledger/${PARTITION_FILES[r]}`);
    if (role) {
      // Check the very bytes that go in, not the file, which another program may be adding to.
      const text = bytes.toString("utf8");
      ledgerText.push(text);
      checked.push(ledger.verifyItems(role, ledger.parsePartition(text)));
    }
    add(`cortex/${rel}`, bytes, statSync(full).mtimeMs);
  }
  for (const role of roles) if (!checked.some((c) => c.author_role === role)) checked.push(ledger.verifyItems(role, []));
  assertChainsValid(checked, cfg.homeDir);

  const index = new CortexIndex(cfg.dbPath);
  let state: IndexState;
  try {
    state = index.exportState();
  } finally {
    index.close();
  }
  add(STATE, Buffer.from(JSON.stringify(state), "utf8"), Date.now());

  const emptyFolders: string[] = [];
  const homeInVault = vault && isInside(vault, cfg.homeDir) ? slashes(relative(vault, cfg.homeDir)) : null;
  if (vault) {
    const walk = (rel: string) => {
      const entries = readdirSync(join(vault, rel), { withFileTypes: true });
      if (rel && entries.length === 0) emptyFolders.push(rel);
      for (const entry of entries) {
        const child = rel ? `${rel}/${entry.name}` : entry.name;
        if (child === homeInVault) continue;
        if (entry.isDirectory()) {
          if (entry.name === ".git" || entry.name === "node_modules") skipped.push(child);
          else walk(child);
        } else if (!entry.isFile() || /\.(sqlite3?|db)(-wal|-shm)?$/i.test(entry.name)) {
          // Links could lead outside the vault, and a live database cannot be copied safely as a file.
          skipped.push(child);
        } else {
          let bytes: Buffer;
          try {
            bytes = readFileSync(join(vault, child));
          } catch {
            skipped.push(child);
            continue;
          }
          add(`vault/${child}`, bytes, statSync(join(vault, child)).mtimeMs);
        }
      }
    };
    walk("");
  }

  const createdAt = new Date().toISOString();
  const atRest = atRestOf(ledgerText);
  const manifest: ArchiveManifest = {
    format: FORMAT,
    version: 1,
    created_at: createdAt,
    at_rest: atRest,
    partitions: summarise(checked),
    vault: { included: Boolean(vault), cortex_folder: homeInVault, empty_folders: emptyFolders, skipped, original_path: vault },
    files,
  };
  zip.addFile(MANIFEST, Buffer.from(JSON.stringify(manifest, null, 2), "utf8"));

  mkdirSync(out, { recursive: true });
  const archive = join(out, `cortex-${createdAt.slice(0, 19).replaceAll(":", "").replace("T", "-")}Z.zip`);
  if (existsSync(archive)) throw new Error(`${archive} already exists.`);
  const partial = `${archive}.partial`;
  try {
    writeFileSync(partial, zip.toBuffer(), { flag: "wx" });
    readArchive(partial);
    renameSync(partial, archive);
  } catch (err) {
    rmSync(partial, { force: true });
    throw err;
  }

  return {
    archive,
    bytes: statSync(archive).size,
    files: files.length,
    records: checked.reduce((n, c) => n + c.count, 0),
    vault_included: Boolean(vault),
    skipped,
    warning: atRest === "dpapi"
      ? "These records are locked to this Windows account and cannot be opened on another PC or after a reset."
      : atRest === "aes256gcm"
        ? "These records are encrypted. Keep the ASTRAL_CORTEX_KEY_REF value somewhere safe, because the archive does not hold it."
        : null,
  };
}

/** Opens an archive and checks every file in it against the manifest, before anything is written anywhere. */
function readArchive(archivePath: string): { manifest: ArchiveManifest; content: Map<string, Buffer> } {
  const zip = new AdmZip(readFileSync(archivePath));
  const content = new Map<string, Buffer>();
  for (const entry of zip.getEntries()) {
    if (entry.isDirectory) continue;
    if (content.has(entry.entryName)) throw new Error(`The archive lists ${entry.entryName} twice.`);
    content.set(entry.entryName, entry.getData());
  }
  let manifest: ArchiveManifest;
  try {
    manifest = JSON.parse(content.get(MANIFEST)?.toString("utf8") ?? "") as ArchiveManifest;
  } catch {
    throw new Error("This is not a Cortex archive: its manifest is missing or unreadable.");
  }
  if (manifest.format !== FORMAT || manifest.version !== 1) throw new Error("This is not a Cortex archive this version can read.");
  content.delete(MANIFEST);
  for (const f of manifest.files) {
    assertSafePath(f.path);
    if (!f.path.startsWith("cortex/") && !f.path.startsWith("vault/")) throw new Error(`Unexpected file in the archive: ${f.path}`);
    const bytes = content.get(f.path);
    if (!bytes || bytes.length !== f.size || sha256Hex(bytes) !== f.sha256) throw new Error(`The archive is damaged: ${f.path} does not match its checksum.`);
  }
  if (content.size !== manifest.files.length) throw new Error("The archive holds files its manifest does not list.");
  for (const p of manifest.vault.empty_folders) assertSafePath(p);
  if (manifest.vault.cortex_folder) assertSafePath(manifest.vault.cortex_folder);
  return { manifest, content };
}

function assertSafePath(path: string): void {
  if (!path || isAbsolute(path) || /^[A-Za-z]:|\\|\0/.test(path) || path.split("/").some((p) => p === "" || p === "." || p === "..")) {
    throw new Error(`Unsafe path in the archive: ${path}`);
  }
}

export interface RestoreReport {
  home: string;
  vault: string | null;
  records: number;
  files: number;
  partitions: ArchiveManifest["partitions"];
  in_use: boolean;
  next: string | null;
}

/**
 * Restores an archive into empty folders only, checks it against the manifest, and rebuilds the index.
 * With a vault folder, the vault comes back too and Cortex goes to the same place inside it.
 */
export function restoreArchive(archivePath: string, target: { homeDir?: string; vaultDir?: string }): RestoreReport {
  const { manifest, content } = readArchive(resolve(archivePath));
  const vault = target.vaultDir ? resolve(target.vaultDir) : null;
  if (vault && !manifest.vault.included) throw new Error("This archive has no vault in it. Give a folder for the Cortex records instead.");
  const homeDir = target.homeDir ?? (vault && manifest.vault.cortex_folder ? join(vault, manifest.vault.cortex_folder) : null);
  if (!homeDir) throw new Error("Give an empty folder for the Cortex records.");
  const home = resolve(homeDir);
  if (vault && isInside(home, vault)) throw new Error("The Cortex folder cannot be the vault itself or a folder around it.");
  for (const dir of vault ? [vault, home] : [home]) {
    if (!isEmptyOrMissing(dir)) throw new Error(`${dir} is not empty. Restore only goes into a new or empty folder.`);
    assertOutsideGit(dir);
  }

  const keyRef = process.env.ASTRAL_CORTEX_KEY_REF ?? null;
  const ledger = new PartitionedLedger(null, keyRef);
  const checked = roles.map((role) => {
    try {
      return ledger.verifyItems(role, ledger.parsePartition(content.get(`cortex/ledger/${PARTITION_FILES[role]}`)?.toString("utf8") ?? ""));
    } catch {
      if (manifest.at_rest === "dpapi") {
        throw new Error("These records were locked to the Windows account that wrote them, and this account cannot open them. Restore on that account, with the same ASTRAL_CORTEX_KEY_REF.");
      }
      if (manifest.at_rest === "aes256gcm") throw new Error("These records are encrypted. Set ASTRAL_CORTEX_KEY_REF to the value they were written with, then try again.");
      throw new Error(`The ${role} records in the archive cannot be read.`);
    }
  });
  assertChainsValid(checked, "the archive");
  if (JSON.stringify(summarise(checked)) !== JSON.stringify(roles.map((r) => manifest.partitions.find((p) => p.author_role === r)))) {
    throw new Error("The records in the archive do not match the counts and hashes in its manifest.");
  }

  // Build everything beside the destination and move it into place at the end, so a failure leaves nothing half done.
  const places = vault && isInside(vault, home) ? [vault] : vault ? [vault, home] : [home];
  const staged = new Map(places.map((p) => [p, `${p}.incoming-${process.pid}`]));
  const stagedPath = (finalPath: string) => {
    const place = places.find((p) => isInside(p, finalPath)) as string;
    return join(staged.get(place) as string, relative(place, finalPath));
  };
  const state = JSON.parse(content.get(STATE)?.toString("utf8") ?? "null") as IndexState | null;
  if (!state) throw new Error("The archive is missing its folios, proposals and switches.");
  if (vault && manifest.vault.original_path) moveFolioPaths(state, manifest.vault.original_path, vault);

  let written = 0;
  try {
    for (const dir of staged.values()) {
      if (existsSync(dir)) throw new Error(`${dir} already exists. Remove it and run this again.`);
      mkdirSync(dir, { recursive: true });
    }
    for (const f of manifest.files) {
      if (f.path === STATE || (!vault && f.path.startsWith("vault/"))) continue;
      const dest = f.path.startsWith("vault/")
        ? join(stagedPath(vault as string), f.path.slice("vault/".length))
        : join(stagedPath(home), f.path.slice("cortex/".length));
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, content.get(f.path) as Buffer, { flag: "wx" });
      utimesSync(dest, new Date(), new Date(f.modified_ms));
      if (sha256Hex(readFileSync(dest)) !== f.sha256) throw new Error(`Restore check failed for ${f.path}`);
      written++;
    }
    if (vault) for (const p of manifest.vault.empty_folders) mkdirSync(join(stagedPath(vault), p), { recursive: true });
    for (const sub of ["ledger", "proofs"]) mkdirSync(join(stagedPath(home), sub), { recursive: true });
    for (const [finalPath, dir] of staged) {
      if (existsSync(finalPath)) rmdirSync(finalPath);
      mkdirSync(dirname(finalPath), { recursive: true });
      renameSync(dir, finalPath);
    }
  } catch (err) {
    for (const dir of staged.values()) rmSync(dir, { recursive: true, force: true });
    throw err;
  }

  const inUse = shouldSwitchTo();
  const records = rebuildIndexFor(home, keyRef, (inUse && process.env.ASTRAL_CORTEX_DB) || defaultDbPath(home), state);
  if (inUse) writeSavedHome(home);
  return {
    home,
    vault,
    records,
    files: written,
    partitions: summarise(checked),
    in_use: inUse,
    next: inUse ? null : `Cortex still uses its current folder, because that one has records. To switch: cortex home use "${home}"`,
  };
}

function moveFolioPaths(state: IndexState, oldVault: string, newVault: string): void {
  const prefix = `${slashes(oldVault).replace(/\/+$/, "")}/`;
  for (const f of state.folios) {
    if (f.export_path && slashes(f.export_path).startsWith(prefix)) f.export_path = join(newVault, slashes(f.export_path).slice(prefix.length));
  }
}

/** A fresh PC starts using what was restored. A Cortex that already has records, or a set variable, is left alone. */
function shouldSwitchTo(): boolean {
  if (process.env.ASTRAL_CORTEX_HOME) return false;
  try {
    const cfg = resolveCortexConfig();
    if (cfg.homeSource === "setting" && !existsSync(cfg.homeDir)) return false;
    return !existsSync(cfg.ledgerDir) || new PartitionedLedger(cfg.ledgerDir, cfg.keyRef).readAll().length === 0;
  } catch {
    return false;
  }
}
