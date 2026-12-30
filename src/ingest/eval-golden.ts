import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { dequantizeInt8 } from "../index/embeddings.js";
import { CortexIndex } from "../index/sqlite.js";
import { GRANITE_MODEL_ID } from "../jobs/config.js";
import { embedBatchViaSubprocess, hasModelArtifacts } from "../jobs/onnx-client.js";
import type { Engram } from "../types.js";

export const GoldenCorpusDocSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  content: z.string(),
  tags: z.array(z.string()).default([]),
  author_role: z.enum(["self", "ai", "other"]).default("self"),
  shelf: z.enum(["kept", "saved"]).default("kept"),
  language: z.enum(["en", "tl-mixed"]).default("en"),
});

export const GoldenQuerySchema = z.object({
  id: z.string().min(1),
  language: z.enum(["en", "tl-mixed"]),
  domain: z.string().default("general"),
  query: z.string().min(1),
  relevant_ids: z.array(z.string().min(1)).min(1),
});

export const GoldenEvalSuiteSchema = z.object({
  schema_version: z.string().default("1.0.0"),
  corpus: z.array(GoldenCorpusDocSchema).min(1),
  queries: z.array(GoldenQuerySchema).min(1),
});

export type GoldenEvalSuite = z.infer<typeof GoldenEvalSuiteSchema>;

export interface EvalMetrics {
  recall_at_5: number;
  mrr: number;
  avg_ms: number;
}

export interface EvalModeSummary extends EvalMetrics {
  by_language: {
    en: EvalMetrics;
    tl_mixed: EvalMetrics;
  };
}

export interface GoldenEvalPerQuery {
  id: string;
  language: "en" | "tl-mixed";
  domain: string;
  query: string;
  relevant_ids: string[];
  fts5_top5: string[];
  fts5_recall_at_5: number;
  fts5_rr: number;
  fts5_ms: number;
  hybrid_top5: string[];
  hybrid_recall_at_5: number;
  hybrid_rr: number;
  hybrid_ms: number;
}

export interface GoldenEvalReport {
  schema_version: string;
  model_id: string;
  embedder_mode: "onnx-cpu" | "mock-cpu";
  corpus_size: number;
  query_count: number;
  fts5_only: EvalModeSummary;
  hybrid_int8: EvalModeSummary;
  delta: {
    recall_at_5: number;
    mrr: number;
  };
  per_query: GoldenEvalPerQuery[];
}

function round4(n: number): number {
  return Number(n.toFixed(4));
}

function computeRecallAt5(top5: string[], relevant: Set<string>): number {
  if (relevant.size === 0) return 0;
  let hits = 0;
  for (const id of top5) {
    if (relevant.has(id)) hits++;
  }
  return hits / relevant.size;
}

function computeRR(top5: string[], relevant: Set<string>): number {
  for (let i = 0; i < top5.length; i++) {
    if (relevant.has(top5[i]!)) return 1 / (i + 1);
  }
  return 0;
}

function averageMetrics(rows: Array<{ recall: number; rr: number; ms: number }>): EvalMetrics {
  if (rows.length === 0) return { recall_at_5: 0, mrr: 0, avg_ms: 0 };
  const recallSum = rows.reduce((s, r) => s + r.recall, 0);
  const rrSum = rows.reduce((s, r) => s + r.rr, 0);
  const msSum = rows.reduce((s, r) => s + r.ms, 0);
  return {
    recall_at_5: round4(recallSum / rows.length),
    mrr: round4(rrSum / rows.length),
    avg_ms: Number((msSum / rows.length).toFixed(3)),
  };
}

export interface RunGoldenEvalOptions {
  modelId?: string;
  modelsDir?: string;
  mock?: boolean;
}

export async function runGoldenEval(
  evalPath: string,
  opts: RunGoldenEvalOptions = {},
): Promise<GoldenEvalReport> {
  const raw = readFileSync(evalPath, "utf8").replace(/^\uFEFF/, "");
  const suite = GoldenEvalSuiteSchema.parse(JSON.parse(raw));
  return runGoldenEvalSuite(suite, opts);
}

export async function runGoldenEvalSuite(
  suite: GoldenEvalSuite,
  opts: RunGoldenEvalOptions = {},
): Promise<GoldenEvalReport> {
  const modelId = opts.modelId ?? GRANITE_MODEL_ID;
  const useMock = opts.mock === true || !hasModelArtifacts(modelId, opts.modelsDir);

  const tmpDir = mkdtempSync(join(tmpdir(), "cortex-golden-eval-"));
  const dbPath = join(tmpDir, "eval.sqlite");
  const index = new CortexIndex(dbPath);

  try {
    const baseTime = Date.parse("2026-01-01T00:00:00.000Z");
    index.withTransaction(() => {
      for (let i = 0; i < suite.corpus.length; i++) {
        const doc = suite.corpus[i]!;
        const engram: Engram = {
          engram_id: doc.id,
          schema_version: "1.1.0",
          created_at: new Date(baseTime + i * 1000).toISOString(),
          author_role: doc.author_role,
          shelf: doc.shelf,
          source_platform: "local",
          source_app: "golden-eval",
          source_conversation_id: null,
          idempotency_key: `eval:${doc.id}`,
          title: doc.title,
          content: doc.content,
          redacted: false,
          private: false,
          pasted_mixed: false,
          word_count: doc.content.split(/\s+/).filter(Boolean).length,
          tags: doc.tags,
          project_slug: "golden-eval",
          version_of: null,
          crypto: {
            salt: null,
            payload_hash: "0".repeat(64),
            prev_hash: "0".repeat(64),
            envelope_hash: "0".repeat(64),
          },
          synapses: [],
        };
        index.indexEngram(engram);
      }
    });

    const docTexts = suite.corpus.map((d) => `${d.title}\n${d.content}`);
    const queryTexts = suite.queries.map((q) => q.query);

    const docEmb = await embedBatchViaSubprocess(modelId, docTexts, {
      modelsDir: opts.modelsDir,
      mock: useMock,
    });
    const queryEmb = await embedBatchViaSubprocess(modelId, queryTexts, {
      modelsDir: opts.modelsDir,
      mock: useMock,
    });

    index.withTransaction(() => {
      for (let i = 0; i < suite.corpus.length; i++) {
        const doc = suite.corpus[i]!;
        const v = docEmb.vectors[i]!;
        index.upsertEngramVector(doc.id, modelId, { quant: v.quant, scale: v.scale, dims: docEmb.dims }, doc.tags);
      }
    });

    const perQuery: GoldenEvalPerQuery[] = [];
    for (let i = 0; i < suite.queries.length; i++) {
      const q = suite.queries[i]!;
      const rel = new Set(q.relevant_ids);

      const t0 = performance.now();
      const ftsHits = index.hybridSearchInt8(q.query, { limit: 5, mode: "off" });
      const ftsMs = performance.now() - t0;
      const ftsTop5 = ftsHits.map((h) => h.engram_id);

      const qv = queryEmb.vectors[i]!;
      const queryFloat = dequantizeInt8(qv.quant, qv.scale);
      const t1 = performance.now();
      const hybHits = index.hybridSearchInt8(q.query, {
        limit: 5,
        mode: "hybrid",
        modelId,
        queryVector: queryFloat,
      });
      const hybMs = performance.now() - t1;
      const hybTop5 = hybHits.map((h) => h.engram_id);

      perQuery.push({
        id: q.id,
        language: q.language,
        domain: q.domain,
        query: q.query,
        relevant_ids: q.relevant_ids,
        fts5_top5: ftsTop5,
        fts5_recall_at_5: round4(computeRecallAt5(ftsTop5, rel)),
        fts5_rr: round4(computeRR(ftsTop5, rel)),
        fts5_ms: Number(ftsMs.toFixed(3)),
        hybrid_top5: hybTop5,
        hybrid_recall_at_5: round4(computeRecallAt5(hybTop5, rel)),
        hybrid_rr: round4(computeRR(hybTop5, rel)),
        hybrid_ms: Number(hybMs.toFixed(3)),
      });
    }

    const ftsAll = perQuery.map((p) => ({ recall: p.fts5_recall_at_5, rr: p.fts5_rr, ms: p.fts5_ms }));
    const ftsEn = perQuery.filter((p) => p.language === "en").map((p) => ({ recall: p.fts5_recall_at_5, rr: p.fts5_rr, ms: p.fts5_ms }));
    const ftsTl = perQuery.filter((p) => p.language === "tl-mixed").map((p) => ({ recall: p.fts5_recall_at_5, rr: p.fts5_rr, ms: p.fts5_ms }));

    const hybAll = perQuery.map((p) => ({ recall: p.hybrid_recall_at_5, rr: p.hybrid_rr, ms: p.hybrid_ms }));
    const hybEn = perQuery.filter((p) => p.language === "en").map((p) => ({ recall: p.hybrid_recall_at_5, rr: p.hybrid_rr, ms: p.hybrid_ms }));
    const hybTl = perQuery.filter((p) => p.language === "tl-mixed").map((p) => ({ recall: p.hybrid_recall_at_5, rr: p.hybrid_rr, ms: p.hybrid_ms }));

    const ftsSummary: EvalModeSummary = {
      ...averageMetrics(ftsAll),
      by_language: {
        en: averageMetrics(ftsEn),
        tl_mixed: averageMetrics(ftsTl),
      },
    };
    const hybSummary: EvalModeSummary = {
      ...averageMetrics(hybAll),
      by_language: {
        en: averageMetrics(hybEn),
        tl_mixed: averageMetrics(hybTl),
      },
    };

    return {
      schema_version: suite.schema_version,
      model_id: modelId,
      embedder_mode: docEmb.provider,
      corpus_size: suite.corpus.length,
      query_count: suite.queries.length,
      fts5_only: ftsSummary,
      hybrid_int8: hybSummary,
      delta: {
        recall_at_5: round4(hybSummary.recall_at_5 - ftsSummary.recall_at_5),
        mrr: round4(hybSummary.mrr - ftsSummary.mrr),
      },
      per_query: perQuery,
    };
  } finally {
    index.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
}
