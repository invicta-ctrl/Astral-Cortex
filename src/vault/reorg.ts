import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { readVaultConfig } from "../config.js";
import { scrubSecrets } from "../ingest/scrubber.js";
import { tagBatch } from "../jobs/tagger.js";
import { FrontmatterParser, hasSystemReadmeFrontmatter } from "../workers/tier2-indexers.js";

export const SKIP_WALK_DIRS = new Set([".git", ".obsidian", "node_modules", ".venv", "graphifyy"]);

export const EXPECTED_ZONES = [
  "00-Inbox",
  "01-Projects",
  "02-Areas",
  "03-Resources",
  "04-Archives",
  "05-Folio",
  "05-Log",
  "90-Imports",
  "99-System",
  "_astral",
] as const;

export const LEGACY_99_SYSTEM_DIRS = [
  "Cortex",
  "Graphify",
] as const;

export const PROTECTED_SPATIAL_ZONES = [
  "01-Projects",
  "02-Areas",
  "03-Resources",
  "05-Folio",
] as const;

export const DEFAULT_APPROVED_RETIREMENTS = [
  "01-Projects/Astral-Suite",
  "02-Areas/Astral-Suite-Governance",
] as const;

const PRIVACY_SCAN_EXTS = new Set([".md", ".markdown", ".txt", ".json", ".yaml", ".yml", ".toml", ".env"]);
const MAX_PRIVACY_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SEMANTIC_SAMPLE_CHARS = 4000;

/** Strips fenced code blocks and inline code spans before extracting [[wikilinks]]. */
export function stripCodeAndInline(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, "")
    .replace(/~~~[\s\S]*?~~~/g, "")
    .replace(/`[^`\r\n]*`/g, "");
}

/** Extracts normalized [[wikilink]] targets from Markdown after stripping code fences and inline code. */
export function extractWikilinks(markdown: string): string[] {
  const cleaned = stripCodeAndInline(markdown);
  const found: string[] = [];
  const seen = new Set<string>();
  for (const m of cleaned.matchAll(/\[\[([^\]]+)\]\]/g)) {
    const raw = (m[1] ?? "").trim();
    if (!raw) continue;
    // Strip alias (| or escaped \|) and heading anchor (#)
    let target = raw.split(/\\?\||#/)[0]?.trim() ?? "";
    if (!target) continue;
    if (/^https?:\/\//i.test(target) || target.startsWith("mailto:")) continue;
    target = target.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
    if (!target) continue;
    if (!seen.has(target)) {
      seen.add(target);
      found.push(target);
    }
  }
  return found;
}

export function sha256File(filePath: string): string {
  const buf = readFileSync(filePath);
  return createHash("sha256").update(buf).digest("hex");
}

function toPosixRel(rootDir: string, absPath: string): string {
  return relative(rootDir, absPath).split(sep).join("/");
}

function normRelPath(p: string): string {
  return posix.normalize(p.replace(/\\/g, "/").replace(/^\/+/, "")).replace(/\/+$/, "");
}

/** Deterministic sorted recursive file walk skipping internal/vendor dirs (skips `.obsidian` ONLY at Vault root). */
export function walkVaultFiles(vaultDir: string): string[] {
  const root = resolve(vaultDir);
  if (!existsSync(root)) return [];
  const out: string[] = [];

  const visit = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (entry.name === ".obsidian") {
          if (dir === root) continue;
        } else if (SKIP_WALK_DIRS.has(entry.name)) {
          continue;
        }
        visit(join(dir, entry.name));
      } else if (entry.isFile()) {
        out.push(join(dir, entry.name));
      }
    }
  };

  visit(root);
  return out;
}

/** Unfiltered deterministic sorted recursive walk returning ALL physical files (never skips `.obsidian`, `.git`, etc.). */
export function walkAllFilesRaw(targetDir: string): string[] {
  const root = resolve(targetDir);
  if (!existsSync(root)) return [];
  const out: string[] = [];

  const visit = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        visit(join(dir, entry.name));
      } else if (entry.isFile()) {
        out.push(join(dir, entry.name));
      }
    }
  };

  visit(root);
  return out;
}

/** Finds any nested symlink or NTFS junction inside `targetDir` without following symlinks. */
export function findNestedSymlinks(targetDir: string): string[] {
  const root = resolve(targetDir);
  if (!existsSync(root)) return [];
  const out: string[] = [];

  const visit = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      let isSym = entry.isSymbolicLink();
      if (!isSym) {
        try {
          isSym = lstatSync(full).isSymbolicLink();
        } catch {
          // skip unreadable entry
        }
      }
      if (isSym) {
        out.push(full);
      } else if (entry.isDirectory()) {
        visit(full);
      }
    }
  };

  visit(root);
  return out;
}

export interface SnapshotFileEntry {
  sha256: string;
  bytes: number;
  wikilinks?: string[];
}

export interface ReorgSnapshot {
  schema_version: "1.0.0";
  created_at: string;
  vault_name: string;
  file_count: number;
  markdown_count: number;
  total_wikilinks: number;
  out_path: string;
  files: Record<string, SnapshotFileEntry>;
}

/** Stage 0: Walk Vault, compute SHA-256 + [[wikilinks]] (code stripped), write JSON rollback manifest. */
export function createReorgSnapshot(vaultDir: string, outPath: string): ReorgSnapshot {
  const root = resolve(vaultDir);
  const absFiles = walkVaultFiles(root);
  const files: Record<string, SnapshotFileEntry> = {};
  let markdownCount = 0;
  let totalWikilinks = 0;

  for (const abs of absFiles) {
    const rel = toPosixRel(root, abs);
    const stat = statSync(abs);
    const sha256 = sha256File(abs);
    const ext = extname(abs).toLowerCase();
    if (ext === ".md" || ext === ".markdown") {
      markdownCount++;
      const text = readFileSync(abs, "utf8");
      const wikilinks = extractWikilinks(text);
      totalWikilinks += wikilinks.length;
      files[rel] = { sha256, bytes: stat.size, wikilinks };
    } else {
      files[rel] = { sha256, bytes: stat.size };
    }
  }

  const snapshot: ReorgSnapshot = {
    schema_version: "1.0.0",
    created_at: new Date().toISOString(),
    vault_name: basename(root),
    file_count: absFiles.length,
    markdown_count: markdownCount,
    total_wikilinks: totalWikilinks,
    out_path: resolve(outPath),
    files,
  };

  mkdirSync(dirname(snapshot.out_path), { recursive: true });
  writeFileSync(snapshot.out_path, JSON.stringify(snapshot, null, 2) + "\n", "utf8");
  return snapshot;
}

export interface ZoneAuditReport {
  present: string[];
  missing: string[];
  unexpected_top_level: string[];
  legacy_99_system: string[];
  approved_retirements_present: string[];
  has_vault_config: boolean;
}

export interface BrokenWikilink {
  source: string;
  target: string;
}

export interface DuplicateBasenameGroup {
  basename: string;
  paths: string[];
}

export interface LinkIntegrityReport {
  total_links: number;
  broken_count: number;
  broken_links: BrokenWikilink[];
  duplicate_group_count: number;
  duplicate_file_count: number;
  duplicate_basename_groups: DuplicateBasenameGroup[];
}

export interface PrivacyFinding {
  rel_path: string;
  count: number;
  types: string[];
}

export interface PrivacyScanReport {
  files_scanned: number;
  findings_count: number;
  findings: PrivacyFinding[];
}

export interface DeterministicChecksReport {
  zoneAudit: ZoneAuditReport;
  linkIntegrity: LinkIntegrityReport;
  privacyScan: PrivacyScanReport;
}

function stripMdExtLower(p: string): string {
  return p.toLowerCase().replace(/\.(?:md|markdown)$/, "");
}

function tryDecodeUri(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

interface LinkIndex {
  exactPaths: Set<string>;
  mdNoExtPaths: Set<string>;
  basenames: Set<string>;
  mdBasenameGroups: Map<string, string[]>;
}

function buildLinkIndex(relPaths: readonly string[]): LinkIndex {
  const exactPaths = new Set<string>();
  const mdNoExtPaths = new Set<string>();
  const basenames = new Set<string>();
  const mdBasenameGroups = new Map<string, string[]>();

  for (const rel of relPaths) {
    const low = rel.toLowerCase();
    exactPaths.add(low);
    const ext = posix.extname(low);
    const base = posix.basename(low);
    basenames.add(base);

    if (ext === ".md" || ext === ".markdown") {
      const noExt = stripMdExtLower(rel);
      mdNoExtPaths.add(noExt);
      const baseNoExt = stripMdExtLower(base);
      basenames.add(baseNoExt);
      const group = mdBasenameGroups.get(baseNoExt) ?? [];
      group.push(rel);
      mdBasenameGroups.set(baseNoExt, group);
    }
  }

  return { exactPaths, mdNoExtPaths, basenames, mdBasenameGroups };
}

function resolveWikilink(sourceRel: string, rawTarget: string, idx: LinkIndex): boolean {
  const candidates = new Set<string>([rawTarget, tryDecodeUri(rawTarget)]);
  const sourceDir = posix.dirname(sourceRel);

  for (const cand of candidates) {
    const normVault = normRelPath(cand).toLowerCase();
    const normVaultNoExt = stripMdExtLower(normVault);

    // 1. Vault-root relative match (exact or without .md)
    if (idx.exactPaths.has(normVault) || idx.mdNoExtPaths.has(normVaultNoExt)) {
      return true;
    }

    // 2. Note-relative match (e.g. `evidence/2026-12-01-onboarding-remediation`)
    if (sourceDir && sourceDir !== ".") {
      const normLocal = normRelPath(posix.join(sourceDir, cand)).toLowerCase();
      const normLocalNoExt = stripMdExtLower(normLocal);
      if (idx.exactPaths.has(normLocal) || idx.mdNoExtPaths.has(normLocalNoExt)) {
        return true;
      }
    }

    // 3. Obsidian shortest-path basename match (only when target has no directory separator)
    if (!normVault.includes("/") && (idx.basenames.has(normVault) || idx.basenames.has(normVaultNoExt))) {
      return true;
    }
  }
  return false;
}

function evaluateLinkIntegrity(
  relPaths: readonly string[],
  mdWikilinks: Map<string, string[]>,
): LinkIntegrityReport {
  const idx = buildLinkIndex(relPaths);
  const brokenLinks: BrokenWikilink[] = [];
  let totalLinks = 0;

  for (const [sourceRel, links] of mdWikilinks.entries()) {
    for (const target of links) {
      totalLinks++;
      if (!resolveWikilink(sourceRel, target, idx)) {
        brokenLinks.push({ source: sourceRel, target });
      }
    }
  }

  const duplicateGroups: DuplicateBasenameGroup[] = [];
  let duplicateFileCount = 0;
  for (const [name, paths] of idx.mdBasenameGroups.entries()) {
    if (paths.length >= 2) {
      const sorted = [...paths].sort();
      duplicateGroups.push({ basename: name, paths: sorted });
      duplicateFileCount += sorted.length;
    }
  }
  duplicateGroups.sort((a, b) => b.paths.length - a.paths.length || a.basename.localeCompare(b.basename));
  brokenLinks.sort((a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target));

  return {
    total_links: totalLinks,
    broken_count: brokenLinks.length,
    broken_links: brokenLinks,
    duplicate_group_count: duplicateGroups.length,
    duplicate_file_count: duplicateFileCount,
    duplicate_basename_groups: duplicateGroups,
  };
}

/** Stage 1: Deterministic zone audit, wikilink + duplicate basename integrity, and secret privacy scan. */
export function runDeterministicChecks(
  vaultDir: string,
  opts?: { extraLegacyDirs?: readonly string[] },
): DeterministicChecksReport {
  const root = resolve(vaultDir);
  const expectedSet = new Set<string>(EXPECTED_ZONES);
  const present: string[] = [];
  const missing: string[] = [];
  const unexpectedTopLevel: string[] = [];

  const topEntries = existsSync(root) ? readdirSync(root, { withFileTypes: true }) : [];
  const topDirNames = new Set(topEntries.filter((e) => e.isDirectory()).map((e) => e.name));

  for (const zone of EXPECTED_ZONES) {
    if (topDirNames.has(zone)) present.push(zone);
    else missing.push(zone);
  }
  for (const name of [...topDirNames].sort()) {
    if (!expectedSet.has(name) && !SKIP_WALK_DIRS.has(name)) {
      unexpectedTopLevel.push(name);
    }
  }

  const legacyCandidates = [
    ...LEGACY_99_SYSTEM_DIRS,
    ...(opts?.extraLegacyDirs ?? []).map((d) => d.trim()).filter(Boolean),
  ];
  const legacy99 = [...new Set(legacyCandidates)].filter((d) => existsSync(join(root, "99-System", d)));
  const retirementsPresent = DEFAULT_APPROVED_RETIREMENTS.filter((rel) => existsSync(join(root, rel)));

  const absFiles = walkVaultFiles(root);
  const relPaths: string[] = [];
  const mdWikilinks = new Map<string, string[]>();
  const privacyFindings: PrivacyFinding[] = [];
  let privacyFilesScanned = 0;

  for (const abs of absFiles) {
    const rel = toPosixRel(root, abs);
    relPaths.push(rel);
    const ext = extname(abs).toLowerCase();

    if (ext === ".md" || ext === ".markdown") {
      try {
        const text = readFileSync(abs, "utf8");
        mdWikilinks.set(rel, extractWikilinks(text));
        if (Buffer.byteLength(text, "utf8") <= MAX_PRIVACY_FILE_BYTES) {
          privacyFilesScanned++;
          const scrubbed = scrubSecrets(text);
          if (scrubbed.summary.secrets_scrubbed > 0) {
            privacyFindings.push({
              rel_path: rel,
              count: scrubbed.summary.secrets_scrubbed,
              types: scrubbed.summary.types,
            });
          }
        }
      } catch {
        // skip unreadable file
      }
      continue;
    }

    if (PRIVACY_SCAN_EXTS.has(ext)) {
      try {
        const stat = statSync(abs);
        if (stat.size <= MAX_PRIVACY_FILE_BYTES) {
          privacyFilesScanned++;
          const text = readFileSync(abs, "utf8");
          const scrubbed = scrubSecrets(text);
          if (scrubbed.summary.secrets_scrubbed > 0) {
            privacyFindings.push({
              rel_path: rel,
              count: scrubbed.summary.secrets_scrubbed,
              types: scrubbed.summary.types,
            });
          }
        }
      } catch {
        // skip unreadable file
      }
    }
  }

  return {
    zoneAudit: {
      present,
      missing,
      unexpected_top_level: unexpectedTopLevel,
      legacy_99_system: legacy99,
      approved_retirements_present: retirementsPresent,
      has_vault_config: readVaultConfig(root) !== null,
    },
    linkIntegrity: evaluateLinkIntegrity(relPaths, mdWikilinks),
    privacyScan: {
      files_scanned: privacyFilesScanned,
      findings_count: privacyFindings.length,
      findings: privacyFindings,
    },
  };
}

export interface SemanticMoveProposal {
  rel_path: string;
  current_zone: string;
  suggested_zone: string;
  intent: string;
  domain: string | null;
  language_bucket: "en" | "tl-mixed";
  confidence: number;
  margin: number;
  reason: string;
}

export interface SemanticScanReport {
  scanned_count: number;
  skipped_system_readmes: number;
  skipped_dropzone_imported: number;
  proposals: SemanticMoveProposal[];
}

function suggestZone(intent: string, domain: string | null): string | null {
  if (intent === "project") return "01-Projects";
  if (intent === "procedure" || intent === "reference" || intent === "research") return "03-Resources";
  if (intent === "journal") return "05-Log";
  if (intent === "architecture" && domain === "software-architecture") return "01-Projects";
  if (intent === "preference" || intent === "decision") return "02-Areas";
  return null;
}

/**
 * Stage 2: Read-only semantic scan of `00-Inbox/` and `90-Imports/` (excluding `Dropzone/imported`)
 * for potentially misplaced items. Never moves or modifies files.
 */
export async function scanInboxImportsSemantic(
  vaultDir: string,
  opts?: { allowOnnx?: boolean; modelsDir?: string; limit?: number },
): Promise<SemanticScanReport> {
  const root = resolve(vaultDir);
  const scanRoots = ["00-Inbox", "90-Imports"];
  const limit = opts?.limit ?? 300;
  let skippedSystemReadmes = 0;
  let skippedDropzoneImported = 0;

  const candidates: Array<{ rel: string; currentZone: string; text: string }> = [];

  for (const zone of scanRoots) {
    const zoneDir = join(root, zone);
    if (!existsSync(zoneDir)) continue;
    for (const abs of walkVaultFiles(zoneDir)) {
      const rel = toPosixRel(root, abs);
      if (/^90-Imports\/Dropzone\/imported(?:\/|$)/i.test(rel)) {
        skippedDropzoneImported++;
        continue;
      }
      const ext = extname(abs).toLowerCase();
      if (ext !== ".md" && ext !== ".markdown" && ext !== ".txt") continue;
      if (candidates.length >= limit) break;
      try {
        const raw = readFileSync(abs, "utf8");
        if (hasSystemReadmeFrontmatter(raw)) {
          skippedSystemReadmes++;
          continue;
        }
        candidates.push({ rel, currentZone: zone, text: `${basename(abs, ext)}\n${raw.slice(0, MAX_SEMANTIC_SAMPLE_CHARS)}` });
      } catch {
        // skip unreadable file
      }
    }
  }

  if (candidates.length === 0) {
    return {
      scanned_count: 0,
      skipped_system_readmes: skippedSystemReadmes,
      skipped_dropzone_imported: skippedDropzoneImported,
      proposals: [],
    };
  }

  // Default to fast zero-network rules classification unless caller explicitly enables CPU-only ONNX.
  const preds = await tagBatch(
    candidates.map((c) => c.text),
    {
      mode: opts?.allowOnnx ? "hybrid" : "rules",
      allowOnnx: opts?.allowOnnx === true,
      modelsDir: opts?.modelsDir,
    },
  );

  const proposals: SemanticMoveProposal[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i]!;
    const p = preds[i]!;
    if (p.abstained) continue;
    const suggested = suggestZone(p.intent, p.domain);
    if (!suggested || suggested === c.currentZone) continue;
    proposals.push({
      rel_path: c.rel,
      current_zone: c.currentZone,
      suggested_zone: suggested,
      intent: p.intent,
      domain: p.domain,
      language_bucket: p.language_bucket,
      confidence: p.top1,
      margin: p.margin,
      reason: `intent=${p.intent}${p.domain ? `, domain=${p.domain}` : ""} (top1=${p.top1}, margin=${p.margin})`,
    });
  }

  proposals.sort((a, b) => b.confidence - a.confidence || a.rel_path.localeCompare(b.rel_path));
  return {
    scanned_count: candidates.length,
    skipped_system_readmes: skippedSystemReadmes,
    skipped_dropzone_imported: skippedDropzoneImported,
    proposals,
  };
}

export interface FullVaultAuditReport {
  generated_at: string;
  vault_name: string;
  snapshot?: Omit<ReorgSnapshot, "files">;
  checks: DeterministicChecksReport;
  semantic: SemanticScanReport;
}

/** Stage 3: Renders a concise dry-run Markdown proposals report for owner 1-tap approval. */
export function renderReorgProposalsMarkdown(audit: FullVaultAuditReport): string {
  const { checks, semantic } = audit;
  const lines: string[] = [
    "# Vault Reorganization Dry-Run Proposals",
    "",
    `> Generated: ${audit.generated_at} | Vault: \`${audit.vault_name}\` | **ZERO Vault mutations performed**`,
    "",
    "## Executive Summary",
    "",
    "| Check | Result |",
    "|---|---|",
    `| Stage 0 Snapshot | ${audit.snapshot ? `${audit.snapshot.file_count} files (${audit.snapshot.markdown_count} md, ${audit.snapshot.total_wikilinks} wikilinks)` : "not written"} |`,
    `| Zones Present / Missing | ${checks.zoneAudit.present.length} present / ${checks.zoneAudit.missing.length} missing (${checks.zoneAudit.missing.join(", ") || "none"}) |`,
    `| Legacy \`99-System\` Folders | ${checks.zoneAudit.legacy_99_system.join(", ") || "none"} |`,
    `| Approved Retirements Present | ${checks.zoneAudit.approved_retirements_present.join(", ") || "none"} |`,
    `| \`99-System/Memoria/vault.json\` | ${checks.zoneAudit.has_vault_config ? "present" : "missing"} |`,
    `| Total \`[[wikilinks]]\` | ${checks.linkIntegrity.total_links} |`,
    `| Broken \`[[wikilinks]]\` | ${checks.linkIntegrity.broken_count} |`,
    `| Duplicate \`.md\` Basename Groups | ${checks.linkIntegrity.duplicate_group_count} groups (${checks.linkIntegrity.duplicate_file_count} files) |`,
    `| Privacy Scan Findings | ${checks.privacyScan.findings_count} files (${checks.privacyScan.files_scanned} scanned) |`,
    `| Inbox/Imports Misplaced Proposals | ${semantic.proposals.length} of ${semantic.scanned_count} scanned (skipped ${semantic.skipped_dropzone_imported} Dropzone/imported, ${semantic.skipped_system_readmes} system readmes) |`,
    "",
  ];

  if (checks.zoneAudit.unexpected_top_level.length > 0) {
    lines.push("## Unexpected Top-Level Directories", "");
    for (const d of checks.zoneAudit.unexpected_top_level) lines.push(`- \`${d}/\``);
    lines.push("");
  }

  if (checks.linkIntegrity.duplicate_basename_groups.length > 0) {
    lines.push(`## Duplicate \`.md\` Basename Collision Groups (${checks.linkIntegrity.duplicate_group_count})`, "");
    const shown = checks.linkIntegrity.duplicate_basename_groups.slice(0, 40);
    for (const g of shown) {
      lines.push(`- **\`${g.basename}\`** (${g.paths.length}): ${g.paths.map((p) => `\`${p}\``).join(", ")}`);
    }
    if (checks.linkIntegrity.duplicate_basename_groups.length > shown.length) {
      lines.push(`- _...and ${checks.linkIntegrity.duplicate_basename_groups.length - shown.length} more groups._`);
    }
    lines.push("");
  }

  if (checks.linkIntegrity.broken_links.length > 0) {
    lines.push(`## Broken \`[[wikilinks]]\` (${checks.linkIntegrity.broken_count})`, "");
    const shown = checks.linkIntegrity.broken_links.slice(0, 50);
    for (const b of shown) {
      lines.push(`- \`${b.source}\` -> \`[[${b.target}]]\``);
    }
    if (checks.linkIntegrity.broken_links.length > shown.length) {
      lines.push(`- _...and ${checks.linkIntegrity.broken_links.length - shown.length} more broken links._`);
    }
    lines.push("");
  }

  if (checks.privacyScan.findings.length > 0) {
    lines.push(`## Privacy Scan Findings (${checks.privacyScan.findings_count})`, "");
    lines.push("_Secret values are never recorded; only file paths, counts, and rule types._", "");
    for (const f of checks.privacyScan.findings.slice(0, 50)) {
      lines.push(`- \`${f.rel_path}\` — ${f.count} hit(s) [${f.types.join(", ")}]`);
    }
    lines.push("");
  }

  if (semantic.proposals.length > 0) {
    lines.push(`## Misplaced Inbox/Imports Proposals (${semantic.proposals.length})`, "");
    lines.push("| File | From | Proposed Zone | Reason |", "|---|---|---|---|");
    for (const p of semantic.proposals.slice(0, 50)) {
      lines.push(`| \`${p.rel_path}\` | \`${p.current_zone}\` | \`${p.suggested_zone}\` | ${p.reason} |`);
    }
    lines.push("");
  }

  lines.push(
    "## Approval Gate",
    "",
    "- Approve items individually before generating a `ReorgPlan` JSON.",
    "- Execute Stage 4 ONLY through `cortex reorg-guard --vault <dir> --plan <plan.json>` (dry-run first, then `--apply`).",
    "",
  );

  return lines.join("\n");
}

// --- Stage 4: Independent Meta-Guard (`reorg-guard`) ---

export interface ReorgMove {
  from: string;
  to: string;
  expected_sha256?: string;
}

export interface ReorgCreate {
  path: string;
  content?: string;
  kind?: "file" | "dir";
}

export interface ReorgLinkUpdate {
  path: string;
  from_link: string;
  to_link: string;
}

export interface ReorgReadmeWrite {
  path: string;
  content: string;
}

export interface ReorgPlan {
  schema_version?: string;
  moves?: ReorgMove[];
  deletes?: string[];
  creates?: ReorgCreate[];
  linkUpdates?: ReorgLinkUpdate[];
  readmeWrites?: ReorgReadmeWrite[];
  allowedApprovedRetirements?: string[];
}

export interface ReorgGuardViolation {
  invariant:
    | "memoria_touched"
    | "spatial_memory_guard"
    | "sha256_conservation"
    | "broken_wikilinks"
    | "unauthorized_deletion"
    | "readme_frontmatter"
    | "path_traversal";
  message: string;
  path?: string;
}

export interface ReorgVerificationResult {
  ok: boolean;
  memoria_touched: number;
  sha256_conserved: boolean;
  baseline_broken_links: number;
  simulated_broken_links: number;
  newly_broken_links: number;
  checked_moves: number;
  checked_deletes: number;
  checked_creates: number;
  checked_readmes: number;
  violations: ReorgGuardViolation[];
}

export interface ReorgApplyResult {
  ok: boolean;
  applied: boolean;
  aborted: boolean;
  rolled_back: boolean;
  mutations_performed: number;
  verification: ReorgVerificationResult;
  post_broken_links?: number;
  error?: string;
}

function isUnderPrefix(rel: string, prefix: string): boolean {
  const r = normRelPath(rel).toLowerCase();
  const p = normRelPath(prefix).toLowerCase();
  return r === p || r.startsWith(p + "/");
}

const ALLOWED_VAULT_MEMORIA_WRITES = new Set([
  "99-system/memoria/vault.json",
  "99-system/memoria/readme.md",
  "01-projects/memoria/readme.md",
]);

function touchesMemoriaRepo(
  rawPath: string,
  vaultRoot: string,
  purpose: "move" | "delete" | "create_file" | "create_dir" | "readme" | "link" | "allowlist",
): boolean {
  const unified = rawPath.replace(/\\/g, "/");
  const lower = unified.toLowerCase();
  if (!/(?:^|\/)memoria(?:\.json|\/|$)/.test(lower)) return false;

  // Always block non-Vault paths and handoffs/memoria.json unconditionally.
  if (lower.includes("ai-sessions/handoffs/memoria.json")) return true;

  const abs = isAbsolute(rawPath) ? resolve(rawPath) : resolve(vaultRoot, rawPath);
  const relToVault = toPosixRel(vaultRoot, abs);
  if (!relToVault || relToVault.startsWith("..") || isAbsolute(relToVault)) return true;
  const relLower = normRelPath(relToVault).toLowerCase();

  // Never allow moves, deletes, or allowlist entries targeting any Memoria path.
  if (purpose === "move" || purpose === "delete" || purpose === "allowlist") return true;

  // Allow creating the empty config directory `99-System/Memoria`.
  if (purpose === "create_dir" && relLower === "99-system/memoria") return false;

  // Allow strictly the 3 explicit Vault config / dual-purpose README files.
  if (
    (purpose === "create_file" || purpose === "readme") &&
    ALLOWED_VAULT_MEMORIA_WRITES.has(relLower)
  ) {
    return false;
  }

  return true;
}

function resolveInsideVault(rawPath: string, vaultRoot: string): { abs: string; rel: string } | null {
  if (!rawPath || rawPath.includes("\0")) return null;
  const root = resolve(vaultRoot);
  const abs = isAbsolute(rawPath) ? resolve(rawPath) : resolve(root, rawPath);
  const rel = toPosixRel(root, abs);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
  const normRel = normRelPath(rel);
  if (normRel === "" || normRel === "." || normRel.startsWith("..")) return null;

  let vaultReal: string;
  try {
    vaultReal = realpathSync(root);
  } catch {
    vaultReal = root;
  }

  // Walk every path segment inside the Vault and reject any symlink or NTFS junction.
  const segments = normRel.split("/").filter(Boolean);
  let cur = root;
  let deepestExisting = root;
  for (const seg of segments) {
    cur = join(cur, seg);
    let lst;
    try {
      lst = lstatSync(cur);
    } catch {
      break;
    }
    if (lst.isSymbolicLink()) {
      return null;
    }
    deepestExisting = cur;
  }

  // Verify realpath of the deepest existing ancestor stays strictly inside realpath(vaultRoot).
  try {
    const ancestorReal = realpathSync(deepestExisting);
    const normCmp = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
    const vr = normCmp(vaultReal);
    const ar = normCmp(ancestorReal);
    if (ar !== vr && !ar.startsWith(vr + sep)) {
      return null;
    }
  } catch {
    return null;
  }

  return { abs, rel: normRel };
}

function buildRemappedBrokenKeySet(
  brokenLinks: readonly BrokenWikilink[],
  moves: readonly ReorgMove[],
): Set<string> {
  const moveMap = new Map<string, string>();
  for (const m of moves) {
    moveMap.set(normRelPath(m.from).toLowerCase(), normRelPath(m.to));
  }
  const keys = new Set<string>();
  for (const b of brokenLinks) {
    const srcNorm = normRelPath(b.source);
    const remapped = moveMap.get(srcNorm.toLowerCase()) ?? srcNorm;
    keys.add(`${remapped.toLowerCase()}\0${b.target}`);
  }
  return keys;
}

function findNewlyBrokenLinks(
  baselineBroken: readonly BrokenWikilink[],
  afterBroken: readonly BrokenWikilink[],
  moves: readonly ReorgMove[],
): BrokenWikilink[] {
  const baselineKeys = buildRemappedBrokenKeySet(baselineBroken, moves);
  const newlyBroken: BrokenWikilink[] = [];
  for (const b of afterBroken) {
    const key = `${normRelPath(b.source).toLowerCase()}\0${b.target}`;
    if (!baselineKeys.has(key)) {
      newlyBroken.push(b);
    }
  }
  return newlyBroken;
}

function replaceWikilinkInText(text: string, fromLink: string, toLink: string): string {
  const escaped = fromLink.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`\\[\\[${escaped}((?:\\\\?\\||#)[^\\]]*)?\\]\\]`, "g");
  return text.replace(re, (_m, suffix: string | undefined) => `[[${toLink}${suffix ?? ""}]]`);
}

function effectiveRetirements(plan: ReorgPlan, override?: readonly string[]): string[] {
  const allowBase = new Set((override ?? DEFAULT_APPROVED_RETIREMENTS).map((p) => normRelPath(p).toLowerCase()));
  if (!plan.allowedApprovedRetirements) {
    return [...(override ?? DEFAULT_APPROVED_RETIREMENTS)].map((p) => normRelPath(p));
  }
  // Never allow an untrusted plan to widen past the server-side approved retirement allowlist.
  return plan.allowedApprovedRetirements
    .map((p) => normRelPath(p))
    .filter((p) => allowBase.has(p.toLowerCase()));
}

function hasValidReadmeFrontmatter(content: string): boolean {
  const parsed = new FrontmatterParser().parse(content);
  return parsed.frontmatter.system_readme === true && parsed.frontmatter.index === false;
}

function verifyReorgPlanInternal(
  vaultDir: string,
  plan: ReorgPlan,
  opts?: { approvedRetirements?: readonly string[] },
): { result: ReorgVerificationResult; baselineBroken: BrokenWikilink[] } {
  const vaultRoot = resolve(vaultDir);
  const violations: ReorgGuardViolation[] = [];
  let memoriaTouched = 0;

  const retirements = effectiveRetirements(plan, opts?.approvedRetirements);
  const isApprovedRetirement = (rel: string) => retirements.some((p) => isUnderPrefix(rel, p));
  const isProtectedSpatial = (rel: string) => PROTECTED_SPATIAL_ZONES.some((z) => isUnderPrefix(rel, z));

  const moves = plan.moves ?? [];
  const deletes = plan.deletes ?? [];
  const creates = plan.creates ?? [];
  const linkUpdates = plan.linkUpdates ?? [];
  const readmeWrites = plan.readmeWrites ?? [];

  // Invariant 1: memoria_touched === 0 & path traversal / symlink guard
  const checkMemoriaAndBounds = (
    raw: string,
    label: string,
    purpose: "move" | "delete" | "create_file" | "create_dir" | "readme" | "link",
  ): { abs: string; rel: string } | null => {
    if (touchesMemoriaRepo(raw, vaultRoot, purpose)) {
      memoriaTouched++;
      violations.push({
        invariant: "memoria_touched",
        message: `${label} touches forbidden memoria path: ${raw}`,
        path: raw,
      });
      return null;
    }
    const resolved = resolveInsideVault(raw, vaultRoot);
    if (!resolved) {
      violations.push({
        invariant: "path_traversal",
        message: `${label} escapes Vault root, traverses a symlink, or is invalid: ${raw}`,
        path: raw,
      });
      return null;
    }
    return resolved;
  };

  for (const r of plan.allowedApprovedRetirements ?? []) {
    if (touchesMemoriaRepo(r, vaultRoot, "allowlist")) {
      memoriaTouched++;
      violations.push({
        invariant: "memoria_touched",
        message: `allowedApprovedRetirements touches forbidden memoria path: ${r}`,
        path: r,
      });
    }
  }

  // Track virtual post-plan state for wikilink & SHA-256 simulation
  const absFiles = walkVaultFiles(vaultRoot);
  const baselineRelPaths = absFiles.map((f) => toPosixRel(vaultRoot, f));
  const baselineContent = new Map<string, string>();
  const baselineMdLinks = new Map<string, string[]>();
  for (const abs of absFiles) {
    const ext = extname(abs).toLowerCase();
    if (ext === ".md" || ext === ".markdown") {
      const rel = toPosixRel(vaultRoot, abs);
      const text = readFileSync(abs, "utf8");
      baselineContent.set(rel, text);
      baselineMdLinks.set(rel, extractWikilinks(text));
    }
  }
  const baselineLinkReport = evaluateLinkIntegrity(baselineRelPaths, baselineMdLinks);

  const virtualPaths = new Set<string>(baselineRelPaths);
  const virtualContent = new Map<string, string>(baselineContent);
  const destHashes = new Map<string, string>();
  const seenFromLower = new Set<string>();
  const movedFromLower = new Set<string>();

  // Check moves: Invariants 1, 2 (Spatial-Memory Guard), 3 (SHA-256 conservation), 6 (README frontmatter)
  for (const m of moves) {
    const fromRes = checkMemoriaAndBounds(m.from, "move.from", "move");
    const toRes = checkMemoriaAndBounds(m.to, "move.to", "move");
    if (!fromRes || !toRes) continue;

    const fromKey = fromRes.rel.toLowerCase();
    if (seenFromLower.has(fromKey)) {
      violations.push({
        invariant: "sha256_conservation",
        message: `Duplicate move.from source path: ${fromRes.rel}`,
        path: fromRes.rel,
      });
      continue;
    }
    seenFromLower.add(fromKey);

    if (isProtectedSpatial(fromRes.rel) && !isApprovedRetirement(fromRes.rel)) {
      violations.push({
        invariant: "spatial_memory_guard",
        message: `Unauthorized move inside protected zone: ${fromRes.rel}`,
        path: fromRes.rel,
      });
    }

    if (!existsSync(fromRes.abs) || !statSync(fromRes.abs).isFile()) {
      violations.push({
        invariant: "sha256_conservation",
        message: `Source file missing or not a regular file: ${fromRes.rel}`,
        path: fromRes.rel,
      });
      continue;
    }

    const srcHash = sha256File(fromRes.abs);
    if (m.expected_sha256 && srcHash.toLowerCase() !== m.expected_sha256.toLowerCase()) {
      violations.push({
        invariant: "sha256_conservation",
        message: `Source SHA-256 mismatch for ${fromRes.rel}: expected ${m.expected_sha256}, got ${srcHash}`,
        path: fromRes.rel,
      });
    }

    const toKey = toRes.rel.toLowerCase();
    const isSameFile = fromRes.abs.toLowerCase() === toRes.abs.toLowerCase();
    if (!isSameFile && existsSync(toRes.abs)) {
      if (!statSync(toRes.abs).isFile()) {
        violations.push({
          invariant: "sha256_conservation",
          message: `Destination path exists and is not a regular file: ${toRes.rel}`,
          path: toRes.rel,
        });
      } else {
        const dstHash = sha256File(toRes.abs);
        if (dstHash !== srcHash) {
          violations.push({
            invariant: "sha256_conservation",
            message: `Destination collision with differing SHA-256 at ${toRes.rel}`,
            path: toRes.rel,
          });
        }
      }
    }

    // Validate README frontmatter when renaming a non-README into README.md or moving README.md outside 04-Archives.
    if (posix.basename(toRes.rel).toLowerCase() === "readme.md") {
      const wasAlreadyReadme = posix.basename(fromRes.rel).toLowerCase() === "readme.md";
      const archivingExistingReadme = wasAlreadyReadme && isUnderPrefix(toRes.rel, "04-Archives");
      if (!archivingExistingReadme) {
        const srcText = readFileSync(fromRes.abs, "utf8");
        if (!hasValidReadmeFrontmatter(srcText)) {
          violations.push({
            invariant: "readme_frontmatter",
            message: `Move targeting README.md missing required frontmatter (system_readme: true, index: false): ${fromRes.rel} -> ${toRes.rel}`,
            path: toRes.rel,
          });
        }
      }
    }

    const prevPlannedHash = destHashes.get(toKey);
    if (prevPlannedHash && prevPlannedHash !== srcHash) {
      violations.push({
        invariant: "sha256_conservation",
        message: `Conflicting moves target same destination ${toRes.rel} with different hashes`,
        path: toRes.rel,
      });
    }
    destHashes.set(toKey, srcHash);
    movedFromLower.add(fromKey);

    virtualPaths.delete(fromRes.rel);
    virtualPaths.add(toRes.rel);
    const oldText = virtualContent.get(fromRes.rel);
    if (oldText !== undefined) {
      virtualContent.delete(fromRes.rel);
      virtualContent.set(toRes.rel, oldText);
    }
  }

  // Check deletes: Invariants 1, 2, 5 (Zero Unauthorized Deletions — checks ALL physical files via walkAllFilesRaw)
  for (const d of deletes) {
    const res = checkMemoriaAndBounds(d, "delete", "delete");
    if (!res) continue;

    if (isProtectedSpatial(res.rel) && !isApprovedRetirement(res.rel)) {
      violations.push({
        invariant: "spatial_memory_guard",
        message: `Unauthorized delete inside protected zone: ${res.rel}`,
        path: res.rel,
      });
    }

    const approved = isApprovedRetirement(res.rel);
    let isVirtuallyEmptyDir = false;
    if (existsSync(res.abs) && statSync(res.abs).isDirectory()) {
      const nestedSymlinks = findNestedSymlinks(res.abs);
      if (nestedSymlinks.length > 0) {
        for (const sym of nestedSymlinks) {
          const symRel = normRelPath(toPosixRel(vaultRoot, sym));
          violations.push({
            invariant: "path_traversal",
            message: `Refusing to delete directory containing nested symlink/junction: ${symRel}`,
            path: symRel,
          });
        }
      } else {
        const physicalFiles = walkAllFilesRaw(res.abs).map((f) => normRelPath(toPosixRel(vaultRoot, f)));
        const remainingPhysical = physicalFiles.filter((p) => !movedFromLower.has(p.toLowerCase()));
        const remainingVirtual = [...virtualPaths].filter((p) => isUnderPrefix(p, res.rel));
        isVirtuallyEmptyDir = remainingPhysical.length === 0 && remainingVirtual.length === 0;
      }
    }
    if (!approved && !isVirtuallyEmptyDir) {
      violations.push({
        invariant: "unauthorized_deletion",
        message: `Unauthorized deletion (not in approved retirements and not an empty dir after planned moves): ${res.rel}`,
        path: res.rel,
      });
    }

    for (const p of [...virtualPaths]) {
      if (isUnderPrefix(p, res.rel)) {
        virtualPaths.delete(p);
        virtualContent.delete(p);
      }
    }
  }

  // Check creates: Invariants 1, 2 (Spatial-Memory Guard + no overwrite), 3 (SHA-256 conservation), & 6 (if README.md)
  const createdFilesLower = new Set<string>();
  for (const c of creates) {
    const isDir = c.kind === "dir";
    const res = checkMemoriaAndBounds(c.path, "create", isDir ? "create_dir" : "create_file");
    if (!res) continue;
    if (isDir) continue;
    const text = c.content ?? "";
    const relLower = res.rel.toLowerCase();
    const isReadme = posix.basename(res.rel).toLowerCase() === "readme.md";
    const isExplicitVaultConfig = relLower === "99-system/memoria/vault.json";

    if (existsSync(res.abs) || destHashes.has(relLower) || createdFilesLower.has(relLower)) {
      violations.push({
        invariant: isProtectedSpatial(res.rel) || isReadme ? "spatial_memory_guard" : "sha256_conservation",
        message: `Refusing to overwrite existing file via creates: ${res.rel}`,
        path: res.rel,
      });
    }
    if (isProtectedSpatial(res.rel) && !isReadme && !isExplicitVaultConfig) {
      violations.push({
        invariant: "spatial_memory_guard",
        message: `Refusing non-allowlisted file creation inside protected zone: ${res.rel}`,
        path: res.rel,
      });
    }
    if (isReadme && !hasValidReadmeFrontmatter(text)) {
      violations.push({
        invariant: "readme_frontmatter",
        message: `Generated README.md missing required frontmatter (system_readme: true, index: false): ${res.rel}`,
        path: res.rel,
      });
    }

    createdFilesLower.add(relLower);
    virtualPaths.add(res.rel);
    const ext = posix.extname(res.rel).toLowerCase();
    if (ext === ".md" || ext === ".markdown") {
      virtualContent.set(res.rel, text);
    }
  }

  // Check readmeWrites: Invariants 1, 2 (additive only in protected zones), & 6 (Zero Search Pollution for README.md)
  for (const rw of readmeWrites) {
    const res = checkMemoriaAndBounds(rw.path, "readmeWrite", "readme");
    if (!res) continue;
    const relLower = res.rel.toLowerCase();
    if (posix.basename(res.rel).toLowerCase() !== "readme.md") {
      violations.push({
        invariant: "readme_frontmatter",
        message: `readmeWrites entry must target README.md: ${res.rel}`,
        path: res.rel,
      });
    }
    if (existsSync(res.abs) || destHashes.has(relLower) || createdFilesLower.has(relLower)) {
      violations.push({
        invariant: "spatial_memory_guard",
        message: `Refusing to overwrite existing README.md: ${res.rel}`,
        path: res.rel,
      });
    }
    if (!hasValidReadmeFrontmatter(rw.content)) {
      violations.push({
        invariant: "readme_frontmatter",
        message: `README write missing required frontmatter (system_readme: true, index: false): ${res.rel}`,
        path: res.rel,
      });
    }
    createdFilesLower.add(relLower);
    virtualPaths.add(res.rel);
    virtualContent.set(res.rel, rw.content);
  }

  // Check linkUpdates: Invariant 1 + virtual rewrite
  for (const lu of linkUpdates) {
    const res = checkMemoriaAndBounds(lu.path, "linkUpdate", "link");
    if (!res) continue;
    const current = virtualContent.get(res.rel);
    if (current !== undefined) {
      virtualContent.set(res.rel, replaceWikilinkInText(current, lu.from_link, lu.to_link));
    }
  }

  // Invariant 4: Zero newly broken [[wikilinks]] (exact set diff remapping moved sources)
  const virtualMdLinks = new Map<string, string[]>();
  for (const [rel, text] of virtualContent.entries()) {
    if (virtualPaths.has(rel)) {
      virtualMdLinks.set(rel, extractWikilinks(text));
    }
  }
  const simulatedLinkReport = evaluateLinkIntegrity([...virtualPaths], virtualMdLinks);
  const newlyBroken = findNewlyBrokenLinks(
    baselineLinkReport.broken_links,
    simulatedLinkReport.broken_links,
    moves,
  );
  const newlyBrokenLinks = newlyBroken.length;
  if (newlyBrokenLinks > 0) {
    const sample = newlyBroken
      .slice(0, 3)
      .map((b) => `${b.source} -> [[${b.target}]]`)
      .join("; ");
    violations.push({
      invariant: "broken_wikilinks",
      message: `Plan introduces ${newlyBrokenLinks} newly broken [[wikilink]](s) (baseline=${baselineLinkReport.broken_count}, simulated=${simulatedLinkReport.broken_count}): ${sample}`,
    });
  }

  const sha256Conserved = !violations.some((v) => v.invariant === "sha256_conservation");
  return {
    baselineBroken: baselineLinkReport.broken_links,
    result: {
      ok: violations.length === 0,
      memoria_touched: memoriaTouched,
      sha256_conserved: sha256Conserved,
      baseline_broken_links: baselineLinkReport.broken_count,
      simulated_broken_links: simulatedLinkReport.broken_count,
      newly_broken_links: newlyBrokenLinks,
      checked_moves: moves.length,
      checked_deletes: deletes.length,
      checked_creates: creates.length,
      checked_readmes: readmeWrites.length,
      violations,
    },
  };
}

/**
 * Pre-flight Meta-Guard (`reorg-guard`): enforces all 6 hard invariants read-only before any mutation.
 */
export function verifyReorgPlan(
  vaultDir: string,
  plan: ReorgPlan,
  opts?: { approvedRetirements?: readonly string[] },
): ReorgVerificationResult {
  return verifyReorgPlanInternal(vaultDir, plan, opts).result;
}

/**
 * Executes a `ReorgPlan` strictly behind `verifyReorgPlan`.
 * - Defaults to dry-run (`apply: false`).
 * - On any pre-flight violation: ABORTS with ZERO mutations.
 * - On any post-flight invariant breach or error during `--apply`: FULL ROLLBACK.
 */
export function applyGuardedReorg(
  vaultDir: string,
  plan: ReorgPlan,
  opts?: { apply?: boolean; approvedRetirements?: readonly string[] },
): ReorgApplyResult {
  const vaultRoot = resolve(vaultDir);
  const { result: verification, baselineBroken } = verifyReorgPlanInternal(vaultRoot, plan, {
    approvedRetirements: opts?.approvedRetirements,
  });

  if (!verification.ok) {
    return {
      ok: false,
      applied: false,
      aborted: true,
      rolled_back: false,
      mutations_performed: 0,
      verification,
    };
  }

  if (opts?.apply !== true) {
    return {
      ok: true,
      applied: false,
      aborted: false,
      rolled_back: false,
      mutations_performed: 0,
      verification,
    };
  }

  const undoOps: Array<() => void> = [];
  let mutations = 0;

  try {
    const movedExpectedHashes: Array<{ abs: string; sha256: string; rel: string }> = [];

    // 1. Apply moves with immediate SHA-256 check (two-step rename for Windows case-only renames)
    for (const m of plan.moves ?? []) {
      const fromRes = resolveInsideVault(m.from, vaultRoot)!;
      const toRes = resolveInsideVault(m.to, vaultRoot)!;
      const srcHash = sha256File(fromRes.abs);
      if (fromRes.abs.toLowerCase() === toRes.abs.toLowerCase()) {
        if (fromRes.abs === toRes.abs) {
          movedExpectedHashes.push({ abs: toRes.abs, sha256: srcHash, rel: toRes.rel });
          continue;
        }
        const tmpAbs = join(
          dirname(toRes.abs),
          `.reorg-case-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`,
        );
        renameSync(fromRes.abs, tmpAbs);
        try {
          renameSync(tmpAbs, toRes.abs);
        } catch (err) {
          try { renameSync(tmpAbs, fromRes.abs); } catch { /* ignore */ }
          throw err;
        }
        undoOps.push(() => {
          if (existsSync(toRes.abs)) {
            const rbTmp = join(
              dirname(fromRes.abs),
              `.reorg-rb-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`,
            );
            renameSync(toRes.abs, rbTmp);
            renameSync(rbTmp, fromRes.abs);
          }
        });
        movedExpectedHashes.push({ abs: toRes.abs, sha256: srcHash, rel: toRes.rel });
        mutations++;
        continue;
      }

      const dstExisted = existsSync(toRes.abs);
      const prevDstBuf = dstExisted ? readFileSync(toRes.abs) : null;
      const srcBuf = readFileSync(fromRes.abs);

      mkdirSync(dirname(toRes.abs), { recursive: true });
      copyFileSync(fromRes.abs, toRes.abs);
      const postHash = sha256File(toRes.abs);
      if (postHash !== srcHash) {
        if (prevDstBuf) writeFileSync(toRes.abs, prevDstBuf);
        else rmSync(toRes.abs, { force: true });
        throw new Error(`Post-copy SHA-256 mismatch moving ${fromRes.rel} -> ${toRes.rel}`);
      }
      rmSync(fromRes.abs, { force: true });
      undoOps.push(() => {
        mkdirSync(dirname(fromRes.abs), { recursive: true });
        writeFileSync(fromRes.abs, srcBuf);
        if (prevDstBuf) writeFileSync(toRes.abs, prevDstBuf);
        else rmSync(toRes.abs, { force: true });
      });
      movedExpectedHashes.push({ abs: toRes.abs, sha256: srcHash, rel: toRes.rel });
      mutations++;
    }

    // 2. Apply link updates
    for (const lu of plan.linkUpdates ?? []) {
      const res = resolveInsideVault(lu.path, vaultRoot)!;
      if (!existsSync(res.abs)) continue;
      const prev = readFileSync(res.abs, "utf8");
      const next = replaceWikilinkInText(prev, lu.from_link, lu.to_link);
      if (next !== prev) {
        writeFileSync(res.abs, next, "utf8");
        undoOps.push(() => writeFileSync(res.abs, prev, "utf8"));
        mutations++;
      }
    }

    // 3. Apply creates & readmeWrites
    for (const c of plan.creates ?? []) {
      const res = resolveInsideVault(c.path, vaultRoot)!;
      if (c.kind === "dir") {
        const existed = existsSync(res.abs);
        mkdirSync(res.abs, { recursive: true });
        if (!existed) undoOps.push(() => rmSync(res.abs, { recursive: true, force: true }));
        mutations++;
        continue;
      }
      const existed = existsSync(res.abs);
      const prev = existed ? readFileSync(res.abs) : null;
      mkdirSync(dirname(res.abs), { recursive: true });
      writeFileSync(res.abs, c.content ?? "", "utf8");
      undoOps.push(() => {
        if (prev) writeFileSync(res.abs, prev);
        else rmSync(res.abs, { force: true });
      });
      mutations++;
    }
    for (const entry of plan.readmeWrites ?? []) {
      const res = resolveInsideVault(entry.path, vaultRoot)!;
      const existed = existsSync(res.abs);
      const prev = existed ? readFileSync(res.abs) : null;
      mkdirSync(dirname(res.abs), { recursive: true });
      writeFileSync(res.abs, entry.content, "utf8");
      undoOps.push(() => {
        if (prev) writeFileSync(res.abs, prev);
        else rmSync(res.abs, { force: true });
      });
      mutations++;
    }

    // 4. Apply approved deletes (with full unfiltered in-memory backup via walkAllFilesRaw for rollback)
    for (const d of plan.deletes ?? []) {
      const res = resolveInsideVault(d, vaultRoot)!;
      if (!existsSync(res.abs)) continue;
      const st = statSync(res.abs);
      if (st.isDirectory()) {
        const snapshotFiles = walkAllFilesRaw(res.abs).map((f) => ({ abs: f, data: readFileSync(f) }));
        rmSync(res.abs, { recursive: true, force: true });
        undoOps.push(() => {
          mkdirSync(res.abs, { recursive: true });
          for (const sf of snapshotFiles) {
            mkdirSync(dirname(sf.abs), { recursive: true });
            writeFileSync(sf.abs, sf.data);
          }
        });
      } else {
        const prev = readFileSync(res.abs);
        rmSync(res.abs, { force: true });
        undoOps.push(() => {
          mkdirSync(dirname(res.abs), { recursive: true });
          writeFileSync(res.abs, prev);
        });
      }
      mutations++;
    }

    // Post-flight checks: 100% SHA-256 conservation & zero newly broken [[wikilinks]] (exact set diff)
    for (const item of movedExpectedHashes) {
      if (!existsSync(item.abs) || sha256File(item.abs) !== item.sha256) {
        throw new Error(`Post-flight SHA-256 conservation failed for ${item.rel}`);
      }
    }
    const postChecks = runDeterministicChecks(vaultRoot);
    const postNewlyBroken = findNewlyBrokenLinks(
      baselineBroken,
      postChecks.linkIntegrity.broken_links,
      plan.moves ?? [],
    );
    if (postNewlyBroken.length > 0) {
      const sample = postNewlyBroken
        .slice(0, 3)
        .map((b) => `${b.source} -> [[${b.target}]]`)
        .join("; ");
      throw new Error(
        `Post-flight introduced ${postNewlyBroken.length} newly broken [[wikilink]](s): ${sample}`,
      );
    }

    return {
      ok: true,
      applied: true,
      aborted: false,
      rolled_back: false,
      mutations_performed: mutations,
      verification,
      post_broken_links: postChecks.linkIntegrity.broken_count,
    };
  } catch (err) {
    // Full rollback in reverse order
    for (let i = undoOps.length - 1; i >= 0; i--) {
      try {
        undoOps[i]!();
      } catch {
        // continue rolling back remaining ops
      }
    }
    return {
      ok: false,
      applied: false,
      aborted: true,
      rolled_back: true,
      mutations_performed: 0,
      verification,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
