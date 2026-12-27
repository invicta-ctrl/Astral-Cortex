#!/usr/bin/env node
import { CortexEngine } from "./engine.js";
import { runStdioMcpServer } from "./mcp/server.js";

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  const engine = new CortexEngine();

  if (!cmd || cmd === "mcp") {
    await runStdioMcpServer(engine.policy);
    return;
  }

  try {
    if (cmd === "status") {
      console.log(JSON.stringify({
        config: {
          homeDir: engine.config.homeDir,
          dbPath: engine.config.dbPath,
          routerMode: engine.config.routerMode,
        },
        reading_off: engine.index.getReadingOff(),
        counts: engine.index.getCounts(),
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

    if (cmd === "ingest") {
      const [platform, archivePath, projectSlug] = args;
      if (!platform || !archivePath || !["chatgpt", "claude", "gemini"].includes(platform)) {
        throw new Error("Usage: cortex ingest <chatgpt|claude|gemini> <archivePath> [projectSlug]");
      }
      const report = await engine.ingest(archivePath, platform as "chatgpt" | "claude" | "gemini", projectSlug ?? null);
      console.log(JSON.stringify({
        platform: report.platform,
        archive_type: report.archive_type,
        ingested: report.ingested.length,
        secrets_scrubbed: report.secrets_scrubbed,
        by_role: report.by_role,
      }, null, 2));
      return;
    }

    throw new Error(`Unknown command: ${cmd}. Supported: mcp, status, verify, search, ingest`);
  } finally {
    engine.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
