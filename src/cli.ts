#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { exportArchive, restoreArchive } from "./archive.js";
import { resolveCortexConfig, settingsPath } from "./config.js";
import { CortexEngine } from "./engine.js";
import { catchUp, ledgerCounts, moveHome, rebuildCurrentIndex, useHome } from "./home.js";
import { claimHandoff, packHandoffs, releaseHandoff, setHandoff, showHandoff } from "./handoff.js";
import { writeWorkspaceIndex } from "./workspace-index.js";
import {
  AntigravityAdapter,
  ClaudeCodeAdapter,
  defaultStateDir,
  deriveProjectSlug,
  GeminiCliAdapter,
  normalizeSlug,
  readCursors,
  runIngestWatch,
  sweepImportDropFolders,
  writeCursors,
  type WatchSourceFilter,
} from "./ingest/adapters/index.js";
import type { ExportProvider } from "./ingest/unpacker.js";
import { runAudit } from "./ingest/audit.js";
import { cleanKeys } from "./clean-keys.js";
import { cloudGrants, syncCortexCloud } from "./sync/cloud.js";
import { runGoldenEval } from "./ingest/eval-golden.js";
import { backfillProvenance, tagSyntheticEngrams } from "./ingest/provenance.js";
import { backfillTitlesAndSpaces } from "./ingest/titles.js";
import { generateDigests } from "./ingest/digest.js";
import {
  downloadPinnedModel,
  GRANITE_MODEL_ID,
  JOB_NAMES,
  JobRunner,
  PINNED_MODELS,
  type JobName,
} from "./jobs/index.js";
import { runStdioMcpServer } from "./mcp/server.js";
import { runStdioIpcServer } from "./ipc/server.js";
import { homedir } from "node:os";
import { createSqliteSnapshot, rebuildCortexDatabase } from "./snapshot.js";
import {
  applyGuardedReorg,
  createReorgSnapshot,
  renderReorgProposalsMarkdown,
  runDeterministicChecks,
  scanInboxImportsSemantic,
  type ReorgPlan,
} from "./vault/reorg.js";
import type { SessionTurnInput } from "./types.js";

const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));

function takeOption(args: string[], name: string): string | undefined {
  const at = args.indexOf(name);
  if (at === -1) return undefined;
  const [, value] = args.splice(at, 2);
  if (!value || value.startsWith("--")) throw new Error(`${name} needs a folder`);
  return value;
}

/** Commands about where the records live. They run before the engine opens the current folder. */
function runFolderCommand(cmd: string | undefined, args: string[]): boolean {
  if (cmd === "home") {
    const [action, dir, ...extra] = args;
    if (!action) {
      const cfg = resolveCortexConfig();
      print({ home: cfg.homeDir, chosen_by: cfg.homeSource, setting_file: settingsPath(), index: cfg.dbPath });
      return true;
    }
    if (!dir || extra.length > 0 || !["move", "use", "catch-up"].includes(action)) {
      throw new Error('Usage: cortex home | cortex home move "<new folder>" | cortex home use "<folder>" | cortex home catch-up "<old folder>"');
    }
    print(action === "move" ? moveHome(dir) : action === "use" ? useHome(dir) : catchUp(dir));
    return true;
  }
  if (cmd === "export") {
    const vaultDir = takeOption(args, "--vault");
    if (args.length !== 1) throw new Error('Usage: cortex export "<archive folder>" [--vault "<vault folder>"]');
    print(exportArchive(args[0], { vaultDir }));
    return true;
  }
  if (cmd === "restore") {
    const vaultDir = takeOption(args, "--vault");
    if (args.length < 1 || args.length > 2 || (args.length === 1 && !vaultDir)) {
      throw new Error('Usage: cortex restore "<archive.zip>" "<empty folder>" | cortex restore "<archive.zip>" --vault "<empty vault folder>"');
    }
    print(restoreArchive(args[0], { homeDir: args[1], vaultDir }));
    return true;
  }
  if (cmd === "rebuild-index") {
    print(rebuildCurrentIndex());
    return true;
  }
  if (cmd === "snapshot") {
    const outDir = takeOption(args, "--out");
    const cfg = resolveCortexConfig();
    print(createSqliteSnapshot(cfg, { outDir }));
    return true;
  }
  if (cmd === "rebuild") {
    const vaultDir = takeOption(args, "--vault");
    const homeDir = takeOption(args, "--home");
    print(rebuildCortexDatabase({
      ...(vaultDir ? { vaultDir } : {}),
      ...(homeDir ? { homeDir } : {}),
    }));
    return true;
  }
  if (cmd === "workspace-index") {
    const rootDir = takeOption(args, "--root");
    const outDir = takeOption(args, "--out");
    const vaultDir = takeOption(args, "--vault");
    print(writeWorkspaceIndex({ rootDir, outDir, vaultDir }));
    return true;
  }
  if (cmd === "handoff" && args[0] && args[0] !== "show") {
    const [action, ...rest] = args;
    const flags = {
      project: undefined as string | undefined,
      owner: undefined as string | undefined,
      branch: undefined as string | undefined,
      head: undefined as string | undefined,
      next: undefined as string | undefined,
      sync: undefined as string | undefined,
      verified: undefined as string | undefined,
      decisions: [] as string[],
      blockers: [] as string[],
      worktrees: undefined as string[] | undefined,
      ttlHours: undefined as number | undefined,
      out: undefined as string | undefined,
      dir: undefined as string | undefined,
      force: false,
    };
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === "--project" && rest[i + 1]) flags.project = rest[++i];
      else if (a === "--owner" && rest[i + 1]) flags.owner = rest[++i];
      else if (a === "--branch" && rest[i + 1]) flags.branch = rest[++i];
      else if (a === "--head" && rest[i + 1]) flags.head = rest[++i];
      else if (a === "--next" && rest[i + 1]) flags.next = rest[++i];
      else if (a === "--sync" && rest[i + 1]) flags.sync = rest[++i];
      else if (a === "--verified" && rest[i + 1]) flags.verified = rest[++i];
      else if (a === "--decision" && rest[i + 1]) flags.decisions.push(rest[++i]!);
      else if (a === "--blocker" && rest[i + 1]) flags.blockers.push(rest[++i]!);
      else if (a === "--worktrees" && rest[i + 1]) flags.worktrees = rest[++i]!.split(",").map((s) => s.trim()).filter(Boolean);
      else if (a === "--ttl-hours" && rest[i + 1]) flags.ttlHours = Number(rest[++i]);
      else if (a === "--out" && rest[i + 1]) flags.out = rest[++i];
      else if (a === "--dir" && rest[i + 1]) flags.dir = rest[++i];
      else if (a === "--force") flags.force = true;
    }
    if (action === "claim") {
      if (!flags.project || !flags.owner) throw new Error("Usage: cortex handoff claim --project <slug> --owner <slot> [--ttl-hours 4] [--force] [--dir <dir>]");
      print(claimHandoff({ project: flags.project, owner: flags.owner, ttlHours: flags.ttlHours, force: flags.force, dir: flags.dir }));
      return true;
    }
    if (action === "release") {
      if (!flags.project || !flags.owner) throw new Error("Usage: cortex handoff release --project <slug> --owner <slot> [--force] [--dir <dir>]");
      print(releaseHandoff({ project: flags.project, owner: flags.owner, force: flags.force, dir: flags.dir }));
      return true;
    }
    if (action === "set") {
      if (!flags.project || !flags.owner || !flags.branch || !flags.head || !flags.next) {
        throw new Error('Usage: cortex handoff set --project <slug> --owner <slot> --branch <b> --head <sha> --next "..." [--sync ...] [--verified ...] [--decision ...] [--blocker ...] [--worktrees "a,b"] [--force] [--dir <dir>]');
      }
      print(setHandoff({
        project: flags.project,
        owner: flags.owner,
        branch: flags.branch,
        head: flags.head,
        next: flags.next,
        sync: flags.sync,
        verified: flags.verified,
        decisions: flags.decisions.length > 0 ? flags.decisions : undefined,
        blockers: flags.blockers.length > 0 ? flags.blockers : undefined,
        worktrees: flags.worktrees,
        ttlHours: flags.ttlHours,
        force: flags.force,
        dir: flags.dir,
      }));
      return true;
    }
    if (action === "pack") {
      print(packHandoffs({ project: flags.project, outPath: flags.out, dir: flags.dir }));
      return true;
    }
    throw new Error(`Unknown handoff action: "${action}". Expected: show|set|claim|release|pack`);
  }
  return false;
}

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === "eval-golden") {
    let filePath = "golden-eval.json";
    let modelId: string | undefined;
    let modelsDir: string | undefined;
    let mock = false;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--file" && args[i + 1]) filePath = args[++i]!;
      else if (args[i] === "--model" && args[i + 1]) modelId = args[++i]!;
      else if (args[i] === "--models-dir" && args[i + 1]) modelsDir = args[++i]!;
      else if (args[i] === "--mock") mock = true;
    }
    const report = await runGoldenEval(filePath, { modelId, modelsDir, mock });
    print(report);
    return;
  }
  if (cmd === "vault-audit") {
    let vaultDir: string | undefined;
    let snapshotPath: string | undefined;
    let proposalsPath: string | undefined;
    let allowOnnx = false;
    let modelsDir: string | undefined;
    const extraLegacyDirs: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--vault" && args[i + 1]) vaultDir = args[++i]!;
      else if (args[i] === "--snapshot" && args[i + 1]) snapshotPath = args[++i]!;
      else if (args[i] === "--proposals" && args[i + 1]) proposalsPath = args[++i]!;
      else if (args[i] === "--models-dir" && args[i + 1]) modelsDir = args[++i]!;
      else if (args[i] === "--extra-legacy" && args[i + 1]) {
        for (const part of args[++i]!.split(",")) {
          const trimmed = part.trim();
          if (trimmed) extraLegacyDirs.push(trimmed);
        }
      }
      else if (args[i] === "--onnx") allowOnnx = true;
    }
    if (!vaultDir) {
      throw new Error("Usage: cortex vault-audit --vault <dir> [--snapshot <out.json>] [--proposals <out.md>] [--extra-legacy <name>] [--onnx]");
    }
    const snapshot = snapshotPath ? createReorgSnapshot(vaultDir, snapshotPath) : undefined;
    const checks = runDeterministicChecks(vaultDir, { extraLegacyDirs });
    const semantic = await scanInboxImportsSemantic(vaultDir, { allowOnnx, modelsDir });
    const full = {
      generated_at: new Date().toISOString(),
      vault_name: basename(vaultDir),
      ...(snapshot
        ? {
            snapshot: {
              schema_version: snapshot.schema_version,
              created_at: snapshot.created_at,
              vault_name: snapshot.vault_name,
              file_count: snapshot.file_count,
              markdown_count: snapshot.markdown_count,
              total_wikilinks: snapshot.total_wikilinks,
              out_path: snapshot.out_path,
            },
          }
        : {}),
      checks,
      semantic,
    };
    if (proposalsPath) {
      mkdirSync(dirname(proposalsPath), { recursive: true });
      writeFileSync(proposalsPath, renderReorgProposalsMarkdown(full), "utf8");
    }
    print({
      vault_name: full.vault_name,
      generated_at: full.generated_at,
      snapshot: full.snapshot ?? null,
      proposals_path: proposalsPath ?? null,
      zones: checks.zoneAudit,
      links: {
        total_links: checks.linkIntegrity.total_links,
        broken_count: checks.linkIntegrity.broken_count,
        duplicate_group_count: checks.linkIntegrity.duplicate_group_count,
        duplicate_file_count: checks.linkIntegrity.duplicate_file_count,
      },
      privacy: {
        files_scanned: checks.privacyScan.files_scanned,
        findings_count: checks.privacyScan.findings_count,
      },
      semantic: {
        scanned_count: semantic.scanned_count,
        skipped_system_readmes: semantic.skipped_system_readmes,
        skipped_dropzone_imported: semantic.skipped_dropzone_imported,
        proposals_count: semantic.proposals.length,
      },
    });
    return;
  }
  if (cmd === "reorg-guard") {
    let vaultDir: string | undefined;
    let planPath: string | undefined;
    let apply = false;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--vault" && args[i + 1]) vaultDir = args[++i]!;
      else if (args[i] === "--plan" && args[i + 1]) planPath = args[++i]!;
      else if (args[i] === "--apply") apply = true;
    }
    if (!vaultDir || !planPath) {
      throw new Error("Usage: cortex reorg-guard --vault <dir> --plan <plan.json> [--apply]");
    }
    const plan = JSON.parse(readFileSync(planPath, "utf8").replace(/^\uFEFF/, "")) as ReorgPlan;
    const result = applyGuardedReorg(vaultDir, plan, { apply });
    print(result);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (runFolderCommand(cmd, args)) return;
  const engine = new CortexEngine();

  if (!cmd || cmd === "mcp") {
    await runStdioMcpServer(engine.policy);
    return;
  }

  if (cmd === "ipc") {
    await runStdioIpcServer(engine);
    return;
  }

  try {
    if (cmd === "status") {
      console.log(JSON.stringify({
        config: {
          homeDir: engine.config.homeDir,
          homeChosenBy: engine.config.homeSource,
          dbPath: engine.config.dbPath,
          routerMode: engine.config.routerMode,
        },
        reading_off: engine.index.getReadingOff(),
        writing_off: engine.index.getWritingOff(),
        counts: engine.index.getCounts(),
        ledger: ledgerCounts(engine.ledger),
      }, null, 2));
      return;
    }

    if (cmd === "verify") {
      const results = engine.verifyChains();
      console.log(JSON.stringify({ all_valid: results.every((r) => r.valid), partitions: results }, null, 2));
      if (!results.every((r) => r.valid)) process.exitCode = 1;
      return;
    }

    if (cmd === "search") {
      const query = args.join(" ").trim();
      if (!query) throw new Error("Usage: cortex search <query>");
      const hits = engine.index.search({ query });
      console.log(JSON.stringify({ count: hits.length, hits }, null, 2));
      return;
    }

    if (cmd === "topics") {
      print(engine.index.getReadingOff() ? { error: "READING_OFF" } : engine.index.topics());
      return;
    }

    if (cmd === "ingest") {
      const [platform, archivePath, projectSlug] = args;
      const supported: ExportProvider[] = ["auto", "chatgpt", "claude", "gemini", "grok", "deepseek", "perplexity", "takeout-html", "markdown"];
      if (!platform || !archivePath || !supported.includes(platform as ExportProvider)) {
        throw new Error(`Usage: cortex ingest <${supported.join("|")}> <archivePath> [projectSlug]`);
      }
      const safeProjectSlug = projectSlug ? normalizeSlug(projectSlug) : null;
      const report = await engine.ingest(archivePath, platform as ExportProvider, safeProjectSlug);
      console.log(JSON.stringify({
        platform: report.platform,
        provider: report.provider,
        archive_type: report.archive_type,
        ingested: report.ingested.length,
        skipped_duplicates: report.skipped_duplicates,
        quarantined: report.quarantined,
        quarantine_reasons: report.quarantine_reasons,
        secrets_scrubbed: report.secrets_scrubbed,
        by_role: report.by_role,
      }, null, 2));
      return;
    }

    if (cmd === "ingest-hook") {
      // Usage: cortex ingest-hook --source <claude|gemini|antigravity|router> [--session <id>] [--project <slug>] [--file <path>] [--delete-file] [--state-dir <dir>]
      let source = "router";
      let sessionId = `sess_${Date.now()}`;
      let projectSlug: string | null = null;
      let filePath: string | null = null;
      let deleteFile = false;
      let stateDir = defaultStateDir();
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--source" && args[i + 1]) source = args[++i];
        else if (args[i] === "--session" && args[i + 1]) sessionId = args[++i];
        else if (args[i] === "--project" && args[i + 1]) projectSlug = args[++i];
        else if (args[i] === "--file" && args[i + 1]) filePath = args[++i];
        else if (args[i] === "--delete-file") deleteFile = true;
        else if (args[i] === "--state-dir" && args[i + 1]) stateDir = args[++i];
      }

      let raw = "";
      try {
        raw = filePath ? readFileSync(filePath, "utf8") : readFileSync(0, "utf8");
      } catch (err) {
        console.error(`cortex ingest-hook: unable to read input (${err instanceof Error ? err.message : String(err)})`);
        return;
      } finally {
        if (deleteFile && filePath) {
          try { rmSync(filePath, { force: true }); } catch { /* ignore */ }
        }
      }

      const trimmed = raw.replace(/^\uFEFF/, "").trim();
      if (!trimmed) {
        console.error("cortex ingest-hook: empty input, skipping");
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch (err) {
        console.error(`cortex ingest-hook: malformed JSON input (${err instanceof Error ? err.message : String(err)})`);
        return;
      }

      // 1. Pre-normalized turns array or { turns: [...] }
      if (Array.isArray(parsed) || (parsed && typeof parsed === "object" && Array.isArray((parsed as { turns?: unknown }).turns))) {
        const obj = Array.isArray(parsed) ? null : (parsed as { session_id?: string; project_slug?: string; turns: SessionTurnInput[] });
        const turns = Array.isArray(parsed) ? (parsed as SessionTurnInput[]) : obj!.turns;
        const finalSession = obj?.session_id || sessionId;
        const finalProject = obj?.project_slug ?? projectSlug;
        const res = engine.ingestSession({
          session_id: finalSession,
          source_app: source,
          project_slug: finalProject,
          turns,
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }

      // 2. Raw hook stdin JSON (transcript_path, session_id, cwd, conversationId, hook_event_name)
      if (!parsed || typeof parsed !== "object") {
        console.error("cortex ingest-hook: unsupported payload shape, skipping");
        return;
      }
      const hook = parsed as Record<string, unknown>;
      const hookCwd = typeof hook.cwd === "string"
        ? hook.cwd
        : Array.isArray(hook.workspacePaths) && typeof hook.workspacePaths[0] === "string"
          ? hook.workspacePaths[0]
          : null;
      const derivedProject = projectSlug ?? deriveProjectSlug(hookCwd);
      const transcriptPath = typeof hook.transcript_path === "string" && hook.transcript_path
        ? hook.transcript_path
        : typeof hook.transcriptPath === "string" && hook.transcriptPath
          ? hook.transcriptPath
          : null;
      const convId = typeof hook.conversationId === "string" && hook.conversationId
        ? hook.conversationId
        : typeof hook.conversation_id === "string" && hook.conversation_id
          ? hook.conversation_id
          : typeof hook.session_id === "string" && hook.session_id
            ? hook.session_id
            : null;

      let targetFile: string | null = transcriptPath;
      const normSource = source.toLowerCase();
      if (!targetFile && normSource.includes("antigravity") && convId) {
        const candidates = [
          join(homedir(), ".gemini", "antigravity", "brain", convId, ".system_generated", "logs", "transcript_full.jsonl"),
          join(homedir(), ".gemini", "antigravity", "brain", convId, ".system_generated", "logs", "transcript.jsonl"),
          join(homedir(), ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "logs", "transcript_full.jsonl"),
          join(homedir(), ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "logs", "transcript.jsonl"),
        ];
        targetFile = candidates.find((p) => existsSync(p)) ?? null;
      }

      if (targetFile && existsSync(targetFile)) {
        const adapter = normSource.includes("claude")
          ? new ClaudeCodeAdapter()
          : normSource.includes("gemini")
            ? new GeminiCliAdapter()
            : new AntigravityAdapter();
        const cursorPath = join(stateDir, "ingest-cursors.json");
        const store = readCursors(cursorPath);
        const chunk = adapter.parseIncremental(targetFile, store.cursors[targetFile]);
        if (chunk && chunk.turns.length > 0) {
          engine.ingestSession({
            session_id: chunk.parent_session_id ? chunk.session_id : (convId || chunk.session_id),
            parent_session_id: chunk.parent_session_id,
            source_app: chunk.source_app,
            source_platform: chunk.source_platform,
            project_slug: derivedProject ?? chunk.project_slug,
            turns: chunk.turns,
          });
          store.cursors[targetFile] = chunk.nextCursor;
          writeCursors(cursorPath, store);
        }
        return;
      }

      // Fallback: run incremental watch for that source if no single transcript_path was supplied
      if (normSource.includes("claude") || normSource.includes("gemini") || normSource.includes("antigravity")) {
        const watchSource: WatchSourceFilter = normSource.includes("claude")
          ? "claude"
          : normSource.includes("gemini")
            ? "gemini"
            : "antigravity";
        runIngestWatch(engine, { source: watchSource, stateDir });
        return;
      }

      console.error(`cortex ingest-hook: no transcript_path or turns found for source=${source}`);
      return;
    }

    if (cmd === "ingest-watch") {
      let source: WatchSourceFilter = "all";
      let dryRun = false;
      let allowBusy = false;
      let stateDir: string | undefined;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--source" && args[i + 1]) {
          const val = args[++i] as WatchSourceFilter;
          if (!["claude", "gemini", "antigravity", "all"].includes(val)) {
            throw new Error(`Invalid --source "${val}". Expected: claude|gemini|antigravity|all`);
          }
          source = val;
        } else if (args[i] === "--dry-run") {
          dryRun = true;
        } else if (args[i] === "--allow-busy") {
          allowBusy = true;
        } else if (args[i] === "--once") {
          // Single-pass incremental sweep (default behavior)
        } else if (args[i] === "--state-dir" && args[i + 1]) {
          stateDir = args[++i];
        }
      }
      const report = runIngestWatch(engine, { source, dryRun, stateDir });
      if (!report.lock_busy) {
        const dropReport = await sweepImportDropFolders(engine, { dryRun, stateDir });
        report.archives_scanned = dropReport.archives_scanned;
        report.archives_ingested = dropReport.archives_ingested;
        report.archives_skipped = dropReport.archives_skipped;
        report.archives_quarantined = dropReport.archives_quarantined;
        report.turns_ingested += dropReport.turns_ingested;
        report.skipped_duplicates += dropReport.skipped_duplicates;
        report.secrets_scrubbed += dropReport.secrets_scrubbed;
        report.errors.push(...dropReport.errors);
      }
      print(report);
      if ((report.lock_busy && !allowBusy) || (!report.lock_busy && report.errors.length > 0)) {
        process.exitCode = 1;
      }
      return;
    }

    if (cmd === "handoff" && args[0] === "show") {
      let project: string | undefined;
      let format: "md" | "json" = "md";
      let dir: string | undefined;
      for (let i = 1; i < args.length; i++) {
        if (args[i] === "--project" && args[i + 1]) project = args[++i];
        else if (args[i] === "--format" && args[i + 1]) {
          const val = args[++i];
          if (val !== "md" && val !== "json") throw new Error(`Invalid --format "${val}". Expected: md|json`);
          format = val;
        } else if (args[i] === "--dir" && args[i + 1]) dir = args[++i];
      }
      const res = showHandoff({ project, format, dir, index: engine.index });
      process.stdout.write(res.text);
      return;
    }

    if (cmd === "digest") {
      let outDir: string | undefined;
      let handoffsDir: string | undefined;
      let workspaceRoot: string | undefined;
      let vaultDir: string | undefined;
      let stateDir: string | undefined;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--out" && args[i + 1]) outDir = args[++i];
        else if (args[i] === "--handoffs-dir" && args[i + 1]) handoffsDir = args[++i];
        else if (args[i] === "--root" && args[i + 1]) workspaceRoot = args[++i];
        else if (args[i] === "--vault" && args[i + 1]) vaultDir = args[++i];
        else if (args[i] === "--state-dir" && args[i + 1]) stateDir = args[++i];
      }
      const result = generateDigests(engine.index, outDir, {
        handoffsDir,
        workspaceRoot,
        vaultDir: vaultDir ?? engine.config.vaultDir,
        stateDir,
      });
      print(result);
      return;
    }

    if (cmd === "audit") {
      let stateDir: string | undefined;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--state-dir" && args[i + 1]) stateDir = args[++i];
      }
      const report = runAudit(engine, { stateDir });
      print(report);
      if (!report.accuracy_ok || !report.chains_valid) {
        process.exitCode = 1;
      }
      return;
    }

    if (cmd === "clean-keys") {
      print(cleanKeys(engine, args.includes("--apply")));
      return;
    }

    if (cmd === "maintain") {
      const force = args.includes("--force");
      const walPath = `${engine.config.dbPath}-wal`;
      const dbBytes = existsSync(engine.config.dbPath) ? statSync(engine.config.dbPath).size : 0;
      const walBytes = existsSync(walPath) ? statSync(walPath).size : 0;
      const threshold = 32 * 1024 * 1024;
      const checkpoint = (force || walBytes >= threshold) ? engine.index.walCheckpoint("PASSIVE") : null;
      const walBytesAfter = existsSync(walPath) ? statSync(walPath).size : 0;
      const check = engine.index.quickCheck();
      const pragmas = engine.index.getPragmaSnapshot();
      const artifactsCount = engine.index.listArtifacts(undefined, 200).length;
      if (args.includes("--compact")) engine.index.compact();
      print({
        ok: check.ok,
        quick_check: check,
        db_bytes: dbBytes,
        wal_bytes_before: walBytes,
        wal_bytes_after: walBytesAfter,
        checkpoint,
        pragmas,
        artifacts_count: artifactsCount,
      });
      if (!check.ok) process.exitCode = 1;
      return;
    }

    if (cmd === "jobs") {
      const action = args[0] ?? "status";
      let jobName: string | undefined;
      let modelId: string | undefined;
      let modelsDir: string | undefined;
      let configPath: string | undefined;
      let stateDir: string | undefined;
      let limit: number | undefined;
      let mock = false;
      let force = false;
      for (let i = 1; i < args.length; i++) {
        if (args[i] === "--job" && args[i + 1]) jobName = args[++i]!;
        else if (args[i] === "--model" && args[i + 1]) modelId = args[++i]!;
        else if (args[i] === "--models-dir" && args[i + 1]) modelsDir = args[++i]!;
        else if (args[i] === "--config" && args[i + 1]) configPath = args[++i]!;
        else if (args[i] === "--state-dir" && args[i + 1]) stateDir = args[++i]!;
        else if (args[i] === "--limit" && args[i + 1]) {
          const parsed = Number(args[++i]!);
          if (!Number.isFinite(parsed) || parsed <= 0) {
            throw new Error(`Invalid --limit value: must be a positive number`);
          }
          limit = Math.trunc(parsed);
        }
        else if (args[i] === "--mock") mock = true;
        else if (args[i] === "--force") force = true;
      }
      const runner = new JobRunner(engine, { configPath });
      if (action === "status") {
        print(runner.getStatus(modelsDir));
        return;
      }
      if (action === "run") {
        const target = jobName ?? "";
        if (!(JOB_NAMES as readonly string[]).includes(target)) {
          throw new Error(`Usage: cortex jobs run --job <${JOB_NAMES.join("|")}> [--limit <n>] [--models-dir <dir>] [--config <path>] [--mock]`);
        }
        const res = await runner.runJob(target as JobName, { limit, mock, modelsDir, stateDir });
        print(res);
        if (res.status === "error") process.exitCode = 1;
        return;
      }
      if (action === "download-models") {
        const targets = modelId
          ? [modelId]
          : [GRANITE_MODEL_ID];
        const results = [];
        for (const m of targets) {
          if (!PINNED_MODELS[m]) {
            throw new Error(`Unknown model "${m}". Supported: ${Object.keys(PINNED_MODELS).join(", ")}`);
          }
          results.push(await downloadPinnedModel(m, { modelsDir, force }));
        }
        print({ downloaded: results });
        return;
      }
      throw new Error(`Unknown jobs action: "${action}". Expected: status|run|download-models`);
    }

    if (cmd === "tag-synthetic") {
      const apply = args.includes("--apply");
      const report = tagSyntheticEngrams(engine, { apply });
      print(report);
      return;
    }

    if (cmd === "backfill-provenance") {
      const apply = args.includes("--apply");
      const report = backfillProvenance(engine, { apply });
      print(report);
      return;
    }

    if (cmd === "backfill-titles") {
      const apply = args.includes("--apply");
      const report = backfillTitlesAndSpaces(engine, { apply });
      print(report);
      return;
    }

    if (cmd === "grants") {
      print(await cloudGrants(args));
      return;
    }

    if (cmd === "sync-cloud") {
      const dryRun = args.includes("--dry-run");
      const report = await syncCortexCloud(engine, { dryRun, allowWithdraw: args.includes("--allow-withdraw") });
      print(report);
      if (!report.ok) process.exitCode = 1;
      return;
    }

    throw new Error(`Unknown command: ${cmd}. Supported: mcp, ipc, status, home, export, restore, rebuild-index, snapshot, rebuild, verify, search, topics, ingest, ingest-hook, ingest-watch, digest, audit, eval-golden, jobs, sync-cloud, grants, clean-keys, maintain, handoff, workspace-index, vault-audit, reorg-guard, tag-synthetic, backfill-provenance, backfill-titles`);
  } finally {
    engine.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
