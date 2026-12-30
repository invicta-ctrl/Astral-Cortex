import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CortexEngine } from "../engine.js";
import { sweepImportDropFolders } from "../ingest/adapters/index.js";
import {
  GLICLASS_MODEL_ID,
  GRANITE_MODEL_ID,
  JobConfigManager,
  parseAgentSlot,
  type JobEntryConfig,
  type JobName,
} from "./config.js";
import { linkInferredSynapses, normalizeBatch, persistSyncMetaRows } from "./normalizer.js";
import { embedBatchViaSubprocess, hasModelArtifacts, listModelStatus } from "./onnx-client.js";
import { tagBatch } from "./tagger.js";

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface LockRecord {
  pid: number;
  job: string;
  started_at: string;
}

export function resolveJobsLockPath(cortexHomeDir: string): string {
  return join(cortexHomeDir, "_astral", "queues", "jobs.lock");
}

/**
 * Single-concurrency lock combining an in-process mutex with a cross-process file lock
 * (`<home>/_astral/queues/jobs.lock`) supporting dead-PID / stale-lock recovery.
 */
export class OneAtATimeLock {
  readonly lockPath: string;
  private inProcessLocked = false;
  private readonly staleMs: number;

  constructor(cortexHomeDir: string, staleMs = 15 * 60_000) {
    this.lockPath = resolveJobsLockPath(cortexHomeDir);
    this.staleMs = staleMs;
  }

  tryAcquire(jobName: string): boolean {
    if (this.inProcessLocked) return false;
    mkdirSync(dirname(this.lockPath), { recursive: true });
    const record: LockRecord = {
      pid: process.pid,
      job: jobName,
      started_at: new Date().toISOString(),
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        writeFileSync(this.lockPath, JSON.stringify(record) + "\n", { flag: "wx" });
        this.inProcessLocked = true;
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        if (attempt === 0 && this.tryReclaimStale()) continue;
        return false;
      }
    }
    return false;
  }

  private tryReclaimStale(): boolean {
    try {
      const raw = readFileSync(this.lockPath, "utf8");
      const rec = JSON.parse(raw) as Partial<LockRecord>;
      const ageMs = rec.started_at ? Date.now() - Date.parse(rec.started_at) : Infinity;
      const dead = typeof rec.pid !== "number" || !isPidAlive(rec.pid);
      if (dead || ageMs > this.staleMs) {
        unlinkSync(this.lockPath);
        return true;
      }
    } catch {
      try {
        unlinkSync(this.lockPath);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  release(): void {
    this.inProcessLocked = false;
    try {
      if (existsSync(this.lockPath)) {
        const raw = readFileSync(this.lockPath, "utf8");
        const rec = JSON.parse(raw) as Partial<LockRecord>;
        if (rec.pid === process.pid) {
          unlinkSync(this.lockPath);
        }
      }
    } catch {
      // Never delete a lock owned by another live process on parse/read failure
    }
  }

  async runExclusive<T>(
    jobName: string,
    fn: () => Promise<T>,
  ): Promise<{ acquired: true; value: T } | { acquired: false }> {
    if (!this.tryAcquire(jobName)) {
      return { acquired: false };
    }
    try {
      const value = await fn();
      return { acquired: true, value };
    } finally {
      this.release();
    }
  }
}

export interface CircuitState {
  key: string;
  failures: number;
  last_error: string;
  open_until_ms: number;
}

/**
 * Per-provider/model circuit breaker with 10-minute (600,000 ms) cooldown by default.
 */
export class CircuitBreaker {
  private readonly states = new Map<string, CircuitState>();
  private readonly now: () => number;

  constructor(nowFn: () => number = () => Date.now()) {
    this.now = nowFn;
  }

  isOpen(key: string): boolean {
    const s = this.states.get(key);
    if (!s) return false;
    if (this.now() >= s.open_until_ms) {
      this.states.delete(key);
      return false;
    }
    return true;
  }

  trip(key: string, cooldownMs: number, error: unknown): CircuitState {
    const prev = this.states.get(key);
    const state: CircuitState = {
      key,
      failures: (prev?.failures ?? 0) + 1,
      last_error: error instanceof Error ? error.message : String(error),
      open_until_ms: this.now() + cooldownMs,
    };
    this.states.set(key, state);
    return state;
  }

  reset(key: string): void {
    this.states.delete(key);
  }

  snapshot(): Array<CircuitState & { remaining_ms: number }> {
    const t = this.now();
    const out: Array<CircuitState & { remaining_ms: number }> = [];
    for (const [k, s] of this.states.entries()) {
      if (t >= s.open_until_ms) {
        this.states.delete(k);
        continue;
      }
      out.push({ ...s, remaining_ms: s.open_until_ms - t });
    }
    return out;
  }
}

export interface JobRunResult {
  job: JobName;
  status: "completed" | "skipped_off" | "skipped_lock_busy" | "delegated" | "delegated_agent" | "degraded_fallback" | "error";
  mode_configured: string;
  mode_effective: string;
  fallback_used: boolean;
  elapsed_ms: number;
  details: Record<string, unknown>;
}

export interface JobRunOptions {
  limit?: number;
  mock?: boolean;
  modelsDir?: string;
  stateDir?: string;
  /** Optional custom embedder override for tests (e.g. simulating provider failure to trip breaker). */
  embedFn?: (modelId: string, items: string[]) => Promise<{
    dims: number;
    provider: "onnx-cpu" | "mock-cpu";
    vectors: Array<{ quant: Int8Array; scale: number }>;
  }>;
}

export class JobRunner {
  readonly engine: CortexEngine;
  readonly configManager: JobConfigManager;
  readonly lock: OneAtATimeLock;
  readonly breaker: CircuitBreaker;

  constructor(
    engine: CortexEngine,
    opts?: { configPath?: string; staleLockMs?: number; nowFn?: () => number },
  ) {
    this.engine = engine;
    this.configManager = new JobConfigManager(opts?.configPath);
    this.lock = new OneAtATimeLock(engine.config.homeDir, opts?.staleLockMs);
    this.breaker = new CircuitBreaker(opts?.nowFn);
  }

  getStatus(modelsDir?: string): Record<string, unknown> {
    const cfg = this.configManager.getConfig();
    return {
      config_meta: this.configManager.getMeta(),
      config: cfg,
      lock_path: this.lock.lockPath,
      lock_active: existsSync(this.lock.lockPath),
      circuits_open: this.breaker.snapshot(),
      models: listModelStatus(modelsDir),
      vector_counts: {
        active_model: cfg.active_embedding_model,
        count: this.engine.index.countEngramVectors(cfg.active_embedding_model),
        total_all_models: this.engine.index.countEngramVectors(),
      },
      sync_meta_count: this.engine.index.listSyncMeta(5000).length,
    };
  }

  async runJob(job: JobName, opts: JobRunOptions = {}): Promise<JobRunResult> {
    const start = performance.now();
    // Always hot-reload config on mtimeMs change before running
    const cfg = this.configManager.getConfig();
    const entry: JobEntryConfig = cfg.jobs[job];

    if (entry.mode === "off") {
      return {
        job,
        status: "skipped_off",
        mode_configured: entry.mode,
        mode_effective: "off",
        fallback_used: false,
        elapsed_ms: Number((performance.now() - start).toFixed(2)),
        details: { reason: "job disabled in job-routing.json" },
      };
    }

    if (entry.mode === "cloud") {
      return {
        job,
        status: "delegated",
        mode_configured: entry.mode,
        mode_effective: "cloud",
        fallback_used: false,
        elapsed_ms: Number((performance.now() - start).toFixed(2)),
        details: { reason: "cloud mode configured; local ONNX subprocess stood down" },
      };
    }

    const agentSlot = parseAgentSlot(entry.mode);
    if (agentSlot) {
      return {
        job,
        status: "delegated_agent",
        mode_configured: entry.mode,
        mode_effective: entry.mode,
        fallback_used: false,
        elapsed_ms: Number((performance.now() - start).toFixed(2)),
        details: { agent_slot: agentSlot, note: "job assigned to external agent slot; local runner stood down" },
      };
    }

    const locked = await this.lock.runExclusive(job, () =>
      this.executeJob(
        job,
        entry,
        cfg.cooldown_ms,
        cfg.max_batch_size,
        cfg.active_embedding_model,
        cfg.calibration,
        opts,
        start,
      ),
    );
    if (!locked.acquired) {
      return {
        job,
        status: "skipped_lock_busy",
        mode_configured: entry.mode,
        mode_effective: "lock_busy",
        fallback_used: false,
        elapsed_ms: Number((performance.now() - start).toFixed(2)),
        details: { lock_path: this.lock.lockPath },
      };
    }
    return locked.value;
  }

  private async executeJob(
    job: JobName,
    entry: JobEntryConfig,
    cooldownMs: number,
    maxBatchSize: number,
    activeModelId: string,
    calibration: { min_top1: number; min_margin: number } | undefined,
    opts: JobRunOptions,
    start: number,
  ): Promise<JobRunResult> {
    const requestedLimit = opts.limit !== undefined && Number.isFinite(opts.limit) && opts.limit > 0
      ? Math.trunc(opts.limit)
      : maxBatchSize;
    const batchLimit = Math.max(1, Math.min(requestedLimit, maxBatchSize, 50));
    const minTop1 = calibration?.min_top1;
    const minMargin = calibration?.min_margin;

    if (job === "unpack") {
      const report = await sweepImportDropFolders(this.engine, { stateDir: opts.stateDir });
      return {
        job,
        status: "completed",
        mode_configured: entry.mode,
        mode_effective: "rules",
        fallback_used: false,
        elapsed_ms: Number((performance.now() - start).toFixed(2)),
        details: report as unknown as Record<string, unknown>,
      };
    }

    if (job === "embed") {
      const modelId = entry.model ?? activeModelId ?? GRANITE_MODEL_ID;
      if (entry.mode === "rules") {
        return {
          job,
          status: "skipped_off",
          mode_configured: entry.mode,
          mode_effective: "rules",
          fallback_used: false,
          elapsed_ms: Number((performance.now() - start).toFixed(2)),
          details: { reason: "embed has no rules-only neural mode; FTS5 fallback remains active" },
        };
      }

      if (this.breaker.isOpen(modelId)) {
        return {
          job,
          status: "degraded_fallback",
          mode_configured: entry.mode,
          mode_effective: entry.fallback,
          fallback_used: true,
          elapsed_ms: Number((performance.now() - start).toFixed(2)),
          details: { reason: "circuit_open", model_id: modelId },
        };
      }

      const skipTags = [...new Set(["layer:tool", ...(entry.skip_tags ?? []).map((t) => t.toLowerCase())])];
      const pending = this.engine.index.listUnembeddedEngrams(modelId, batchLimit, skipTags);
      if (pending.length === 0) {
        return {
          job,
          status: "completed",
          mode_configured: entry.mode,
          mode_effective: modelId,
          fallback_used: false,
          elapsed_ms: Number((performance.now() - start).toFixed(2)),
          details: { model_id: modelId, embedded: 0 },
        };
      }

      const hasWeights = Boolean(opts.embedFn || opts.mock || hasModelArtifacts(modelId, opts.modelsDir));
      if (!hasWeights) {
        return {
          job,
          status: "degraded_fallback",
          mode_configured: entry.mode,
          mode_effective: entry.fallback,
          fallback_used: true,
          elapsed_ms: Number((performance.now() - start).toFixed(2)),
          details: { reason: "model_weights_absent", model_id: modelId, pending: pending.length },
        };
      }

      try {
        const items = pending.map((p) => `${p.title}\n${p.content}`);
        const embRes = opts.embedFn
          ? await opts.embedFn(modelId, items)
          : await embedBatchViaSubprocess(modelId, items, {
              modelsDir: opts.modelsDir,
              maxBatchSize: batchLimit,
              mock: opts.mock,
            });
        let stored = 0;
        for (let i = 0; i < pending.length; i++) {
          const ok = this.engine.index.upsertEngramVector(
            pending[i]!.engram_id,
            modelId,
            { quant: embRes.vectors[i]!.quant, scale: embRes.vectors[i]!.scale, dims: embRes.dims },
            pending[i]!.tags,
          );
          if (ok) stored++;
        }
        this.breaker.reset(modelId);
        return {
          job,
          status: "completed",
          mode_configured: entry.mode,
          mode_effective: embRes.provider,
          fallback_used: false,
          elapsed_ms: Number((performance.now() - start).toFixed(2)),
          details: { model_id: modelId, dims: embRes.dims, embedded: stored, provider: embRes.provider },
        };
      } catch (err) {
        const state = this.breaker.trip(modelId, cooldownMs, err);
        return {
          job,
          status: "degraded_fallback",
          mode_configured: entry.mode,
          mode_effective: entry.fallback,
          fallback_used: true,
          elapsed_ms: Number((performance.now() - start).toFixed(2)),
          details: {
            reason: "provider_error_circuit_opened",
            model_id: modelId,
            error: state.last_error,
            cooldown_ms: cooldownMs,
          },
        };
      }
    }

    if (job === "normalize") {
      const enModel = entry.en_model ?? GLICLASS_MODEL_ID;
      const tlModel = entry.tl_model ?? activeModelId ?? GRANITE_MODEL_ID;
      const enOpen = this.breaker.isOpen(enModel);
      const tlOpen = this.breaker.isOpen(tlModel);
      let usedFallback = entry.mode !== "rules" && (enOpen || tlOpen);

      const report = await normalizeBatch(this.engine.index, this.engine.config.homeDir, {
        mode: entry.mode === "rules" ? "rules" : "hybrid",
        enModel,
        tlModel,
        modelsDir: opts.modelsDir,
        mock: opts.mock,
        limit: batchLimit,
        minTop1,
        minMargin,
        allowOnnx: entry.mode !== "rules",
        enModelAvailable: enOpen ? false : undefined,
        tlModelAvailable: tlOpen ? false : undefined,
        onModelError: (mId, err) => {
          usedFallback = true;
          this.breaker.trip(mId, cooldownMs, err);
        },
      });
      if (entry.mode !== "rules" && report.records.some((r) => r.provenance === "auto-rules")) {
        usedFallback = true;
      }

      return {
        job,
        status: usedFallback ? "degraded_fallback" : "completed",
        mode_configured: entry.mode,
        mode_effective: usedFallback ? entry.fallback : entry.mode,
        fallback_used: usedFallback,
        elapsed_ms: Number((performance.now() - start).toFixed(2)),
        details: {
          processed: report.processed,
          abstained: report.abstained,
          en_count: report.en_count,
          tl_mixed_count: report.tl_mixed_count,
          sync_meta_path: report.sync_meta_path,
        },
      };
    }

    if (job === "tag") {
      const enModel = entry.en_model ?? GLICLASS_MODEL_ID;
      const tlModel = entry.tl_model ?? activeModelId ?? GRANITE_MODEL_ID;
      const enOpen = this.breaker.isOpen(enModel);
      const tlOpen = this.breaker.isOpen(tlModel);
      const candidates = this.engine.index.listPublicEngramsForTagging(batchLimit);
      let usedFallback = entry.mode !== "rules" && (enOpen || tlOpen);
      const preds = await tagBatch(
        candidates.map((c) => `${c.title}\n${c.content}`),
        {
          mode: entry.mode === "rules" ? "rules" : "hybrid",
          enModel,
          tlModel,
          modelsDir: opts.modelsDir,
          mock: opts.mock,
          minTop1,
          minMargin,
          allowOnnx: entry.mode !== "rules",
          enModelAvailable: enOpen ? false : undefined,
          tlModelAvailable: tlOpen ? false : undefined,
          onModelError: (mId, err) => {
            usedFallback = true;
            this.breaker.trip(mId, cooldownMs, err);
          },
        },
      );
      if (entry.mode !== "rules" && preds.some((p) => p.provenance === "auto-rules")) {
        usedFallback = true;
      }
      const persisted = candidates.length > 0
        ? persistSyncMetaRows(this.engine.index, this.engine.config.homeDir, candidates, preds)
        : null;
      return {
        job,
        status: usedFallback ? "degraded_fallback" : "completed",
        mode_configured: entry.mode,
        mode_effective: usedFallback ? entry.fallback : entry.mode,
        fallback_used: usedFallback,
        elapsed_ms: Number((performance.now() - start).toFixed(2)),
        details: {
          tagged: preds.length,
          abstained: preds.filter((p) => p.abstained).length,
          en_count: preds.filter((p) => p.language_bucket === "en").length,
          tl_mixed_count: preds.filter((p) => p.language_bucket === "tl-mixed").length,
          sync_meta_path: persisted?.sync_meta_path ?? null,
        },
      };
    }

    if (job === "link") {
      const modelId = entry.model ?? activeModelId ?? GRANITE_MODEL_ID;
      const report = linkInferredSynapses(this.engine.index, modelId, {
        rulesOnly: entry.mode === "rules",
      });
      return {
        job,
        status: "completed",
        mode_configured: entry.mode,
        mode_effective: report.mode,
        fallback_used: entry.mode !== "rules" && report.mode === "rules",
        elapsed_ms: Number((performance.now() - start).toFixed(2)),
        details: report as unknown as Record<string, unknown>,
      };
    }

    if (job === "folio-draft") {
      const folios = this.engine.index.listFolios();
      const stale = folios.filter((f) => f.status === "stale").map((f) => f.folio_id);
      return {
        job,
        status: "completed",
        mode_configured: entry.mode,
        mode_effective: "rules",
        fallback_used: false,
        elapsed_ms: Number((performance.now() - start).toFixed(2)),
        details: { total_folios: folios.length, stale_folios: stale },
      };
    }

    // job === "resume"
    const orphans = this.engine.index.listOrphanEngrams(batchLimit);
    return {
      job,
      status: "completed",
      mode_configured: entry.mode,
      mode_effective: "rules",
      fallback_used: false,
      elapsed_ms: Number((performance.now() - start).toFixed(2)),
      details: { orphan_count: orphans.length, sample_ids: orphans.slice(0, 5).map((o) => o.engram_id) },
    };
  }
}
