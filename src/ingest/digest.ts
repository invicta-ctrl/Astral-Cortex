import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { packHandoffs } from "../handoff.js";
import type { CortexIndex, DigestStats } from "../index/sqlite.js";
import { writeSelfLearningState } from "../jobs/meta-loop.js";
import { writeWorkspaceIndex } from "../workspace-index.js";
import { defaultAiSessionsDir } from "./adapters/index.js";

export interface DigestOptions {
  handoffsDir?: string;
  workspaceRoot?: string;
  vaultDir?: string | null;
  stateDir?: string;
}

export interface DigestResult {
  out_dir: string;
  files: Array<{ name: string; path: string; bytes: number }>;
}

const MAX_BYTES = 1950;

function capUtf8(text: string, maxBytes = MAX_BYTES): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return text;
  let cut = text.slice(0, maxBytes - 24);
  while (Buffer.byteLength(cut + "\n...(truncated)\n", "utf8") > maxBytes && cut.length > 0) {
    cut = cut.slice(0, -16);
  }
  return cut + "\n...(truncated)\n";
}

/** The two digests that count records and name sessions. Cloud sync builds them from the records that may leave. */
export function recordDigests(stats: DigestStats): Array<{ name: string; content: string }> {
  // 1. sessions-index.json (< 2 KB)
  let sessionsList = stats.recent_sessions.slice(0, 12);
  let sessionsJson = JSON.stringify(
    {
      generated_at: stats.generated_at,
      total_saved: stats.total_saved,
      total_kept: stats.total_kept,
      by_source: stats.by_source,
      recent_sessions: sessionsList,
    },
    null,
    2,
  ) + "\n";
  while (Buffer.byteLength(sessionsJson, "utf8") > MAX_BYTES && sessionsList.length > 0) {
    sessionsList = sessionsList.slice(0, -1);
    sessionsJson = JSON.stringify(
      {
        generated_at: stats.generated_at,
        total_saved: stats.total_saved,
        total_kept: stats.total_kept,
        by_source: stats.by_source,
        recent_sessions: sessionsList,
      },
      null,
      2,
    ) + "\n";
  }

  // 2. project-activity.md (< 2 KB)
  const projectLines = [
    "# Project Activity Digest",
    `Generated: ${stats.generated_at} | Kept: ${stats.total_kept} | Saved: ${stats.total_saved}`,
    "",
    "| Project | Kept | Saved | Latest |",
    "|---|---:|---:|---|",
    ...stats.by_project.slice(0, 20).map(
      (p) => `| ${p.project_slug} | ${p.kept} | ${p.saved} | ${p.latest.slice(0, 10)} |`,
    ),
    "",
  ];
  const projectMd = capUtf8(projectLines.join("\n"));

  return [
    { name: "sessions-index.json", content: sessionsJson },
    { name: "project-activity.md", content: projectMd },
  ];
}

export function generateDigests(index: CortexIndex, outDir?: string, options?: DigestOptions): DigestResult {
  const targetDir = outDir ?? join(defaultAiSessionsDir(), "digests");
  mkdirSync(targetDir, { recursive: true });

  const stats = index.getDigestStats();

  // 3. tool-friction.md (< 2 KB)
  const toolLines = [
    "# Tool Friction & Activity Digest",
    `Generated: ${stats.generated_at} | Total tool entries: ${stats.tool_total}`,
    "",
    ...(stats.top_tools.length > 0
      ? [
          "| Tool | Count | Errors |",
          "|---|---:|---:|",
          ...stats.top_tools.slice(0, 15).map((t) => `| ${t.tool} | ${t.count} | ${t.errors} |`),
        ]
      : ["No tool friction entries recorded yet."]),
    "",
  ];
  const toolMd = capUtf8(toolLines.join("\n"));

  const outputs = [
    ...recordDigests(stats),
    { name: "tool-friction.md", content: toolMd },
  ];

  const files: Array<{ name: string; path: string; bytes: number }> = [];
  for (const out of outputs) {
    const filePath = join(targetDir, out.name);
    writeFileSync(filePath, out.content, "utf8");
    files.push({ name: out.name, path: filePath, bytes: Buffer.byteLength(out.content, "utf8") });
  }

  // 4. handoff-pack.md (<= 2 KB, scrubbed for external paste)
  const packed = packHandoffs({
    outPath: join(targetDir, "handoff-pack.md"),
    dir: options?.handoffsDir,
  });
  files.push({ name: "handoff-pack.md", path: packed.out_path, bytes: packed.bytes });

  // 5. workspace-index.md (<= 3.5 KB, optional WORKSPACE_INDEX.json <= 4 KB in vault)
  const wsIdx = writeWorkspaceIndex({
    rootDir: options?.workspaceRoot,
    outDir: targetDir,
    vaultDir: options?.vaultDir ?? null,
  });
  files.push({ name: "workspace-index.md", path: wsIdx.md_path, bytes: wsIdx.md_bytes });

  // 6. self-learning-state.json (<= 2 KB, 7-day shadow-log mode, non-fatal if stateDir unavailable)
  try {
    const resolvedStateDir = options?.stateDir ?? (outDir ? join(targetDir, "..", "state") : join(defaultAiSessionsDir(), "state"));
    const metaState = writeSelfLearningState(index, {
      stateDir: resolvedStateDir,
    });
    files.push({ name: "self-learning-state.json", path: metaState.path, bytes: metaState.bytes });
  } catch {
    // Non-fatal: digest completes even if stateDir is read-only
  }

  return { out_dir: targetDir, files };
}
