import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CortexIndex } from "../index/sqlite.js";
import { defaultAiSessionsDir } from "./adapters/index.js";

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

export function generateDigests(index: CortexIndex, outDir?: string): DigestResult {
  const targetDir = outDir ?? join(defaultAiSessionsDir(), "digests");
  mkdirSync(targetDir, { recursive: true });

  const stats = index.getDigestStats();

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
    { name: "sessions-index.json", content: sessionsJson },
    { name: "project-activity.md", content: projectMd },
    { name: "tool-friction.md", content: toolMd },
  ];

  const files: Array<{ name: string; path: string; bytes: number }> = [];
  for (const out of outputs) {
    const filePath = join(targetDir, out.name);
    writeFileSync(filePath, out.content, "utf8");
    files.push({ name: out.name, path: filePath, bytes: Buffer.byteLength(out.content, "utf8") });
  }

  return { out_dir: targetDir, files };
}
