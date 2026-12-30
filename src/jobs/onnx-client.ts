import { spawn } from "node:child_process";
import { existsSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeInt8Base64 } from "../index/embeddings.js";
import { PINNED_MODELS, resolveModelDir, resolveModelsDir } from "./config.js";
import type { OnnxWorkerRequest, OnnxWorkerResponse } from "./onnx-worker.js";

const DEFAULT_TIMEOUT_MS = 120_000;
const HARD_MAX_BATCH = 50;
export const MAX_WORKER_STDOUT_BYTES = 16 * 1024 * 1024;

function resolveWorkerScriptPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, "onnx-worker.js");
}

export function hasModelArtifacts(modelId: string, modelsDir?: string): boolean {
  const spec = PINNED_MODELS[modelId];
  if (!spec) return false;
  const dir = resolveModelDir(modelId, modelsDir);
  if (!existsSync(dir)) return false;
  const tokExists = existsSync(join(dir, "tokenizer.json"));
  const onnxExists =
    existsSync(join(dir, spec.onnxFile)) ||
    existsSync(join(dir, "onnx", spec.onnxFile));
  return tokExists && onnxExists;
}

export interface ModelStatusEntry {
  model_id: string;
  kind: "embedding" | "classifier";
  license: string;
  languages: string;
  dims: number;
  dir: string;
  installed: boolean;
  bytes: number;
}

export function listModelStatus(modelsDir?: string): ModelStatusEntry[] {
  const root = resolveModelsDir(modelsDir);
  return Object.values(PINNED_MODELS).map((spec) => {
    const dir = join(root, spec.id);
    const installed = hasModelArtifacts(spec.id, root);
    let bytes = 0;
    if (existsSync(dir)) {
      for (const art of spec.artifacts) {
        const p = join(dir, art.localName);
        if (existsSync(p)) {
          try {
            bytes += statSync(p).size;
          } catch {
            // ignore stat errors
          }
        }
      }
    }
    return {
      model_id: spec.id,
      kind: spec.kind,
      license: spec.license,
      languages: spec.languages,
      dims: spec.dims,
      dir,
      installed,
      bytes,
    };
  });
}

export interface DownloadModelResult {
  model_id: string;
  dir: string;
  files: Array<{ name: string; bytes: number; skipped: boolean }>;
}

export async function downloadPinnedModel(
  modelId: string,
  opts?: { modelsDir?: string; force?: boolean; timeoutMs?: number },
): Promise<DownloadModelResult> {
  const spec = PINNED_MODELS[modelId];
  if (!spec) {
    throw new Error(`Unknown pinned model "${modelId}". Supported: ${Object.keys(PINNED_MODELS).join(", ")}`);
  }
  const dir = resolveModelDir(modelId, opts?.modelsDir);
  mkdirSync(dir, { recursive: true });
  const files: Array<{ name: string; bytes: number; skipped: boolean }> = [];
  const timeoutMs = opts?.timeoutMs ?? 120_000;

  for (const art of spec.artifacts) {
    const dest = join(dir, art.localName);
    if (existsSync(dest) && !opts?.force) {
      files.push({ name: art.localName, bytes: statSync(dest).size, skipped: true });
      continue;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(art.url, { signal: ctrl.signal, redirect: "follow" });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} downloading ${art.url}`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength === 0) {
        throw new Error(`Empty response downloading ${art.url}`);
      }
      const tmp = `${dest}.${process.pid}.tmp`;
      writeFileSync(tmp, buf);
      renameSync(tmp, dest);
      files.push({ name: art.localName, bytes: buf.byteLength, skipped: false });
    } finally {
      clearTimeout(timer);
    }
  }
  return { model_id: modelId, dir, files };
}

export function invokeOnnxWorker(
  req: OnnxWorkerRequest,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<OnnxWorkerResponse> {
  const workerPath = resolveWorkerScriptPath();
  if (!existsSync(workerPath)) {
    return Promise.reject(new Error(`ONNX worker script not found at ${workerPath}. Run npm run build first.`));
  }

  return new Promise<OnnxWorkerResponse>((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [workerPath], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      rejectPromise(new Error(`onnx-worker timed out after ${timeoutMs}ms for model=${req.model_id}`));
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > MAX_WORKER_STDOUT_BYTES) {
        settled = true;
        clearTimeout(timer);
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
        rejectPromise(new Error(`onnx-worker stdout exceeded ${MAX_WORKER_STDOUT_BYTES} byte cap`));
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrChunks.length < 32) stderrChunks.push(chunk);
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8").trim();
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
      const lastLine = stdout.split(/\r?\n/).filter(Boolean).pop() ?? "";
      let parsed: OnnxWorkerResponse | null = null;
      if (lastLine) {
        try {
          parsed = JSON.parse(lastLine) as OnnxWorkerResponse;
        } catch {
          parsed = null;
        }
      }
      if (parsed && parsed.ok && code === 0) {
        resolvePromise(parsed);
        return;
      }
      const errMsg = parsed?.error || stderr || `onnx-worker exited with code ${code}`;
      rejectPromise(new Error(errMsg));
    });

    child.stdin.on("error", () => {
      // handled by close/error
    });
    child.stdin.end(JSON.stringify(req));
  });
}

export interface EmbedBatchResult {
  model_id: string;
  dims: number;
  provider: "onnx-cpu" | "mock-cpu";
  vectors: Array<{ quant: Int8Array; scale: number }>;
  elapsed_ms: number;
  subprocesses_spawned: number;
}

export async function embedBatchViaSubprocess(
  modelId: string,
  items: string[],
  opts?: {
    modelsDir?: string;
    maxBatchSize?: number;
    maxLength?: number;
    dims?: number;
    mock?: boolean;
    timeoutMs?: number;
  },
): Promise<EmbedBatchResult> {
  if (items.length === 0) {
    return {
      model_id: modelId,
      dims: opts?.dims ?? PINNED_MODELS[modelId]?.dims ?? 0,
      provider: opts?.mock ? "mock-cpu" : "onnx-cpu",
      vectors: [],
      elapsed_ms: 0,
      subprocesses_spawned: 0,
    };
  }

  const chunkSize = Math.max(1, Math.min(opts?.maxBatchSize ?? HARD_MAX_BATCH, HARD_MAX_BATCH));
  const allowedRoot = resolveModelsDir(opts?.modelsDir);
  const modelDir = resolveModelDir(modelId, allowedRoot);
  const vectors: Array<{ quant: Int8Array; scale: number }> = [];
  let dims = opts?.dims ?? PINNED_MODELS[modelId]?.dims ?? 0;
  let provider: "onnx-cpu" | "mock-cpu" = opts?.mock ? "mock-cpu" : "onnx-cpu";
  let elapsedMs = 0;
  let spawned = 0;

  for (let i = 0; i < items.length; i += chunkSize) {
    const chunk = items.slice(i, i + chunkSize);
    const res = await invokeOnnxWorker(
      {
        op: "embed",
        model_id: modelId,
        model_dir: modelDir,
        allowed_models_root: allowedRoot,
        items: chunk,
        max_length: opts?.maxLength,
        dims: opts?.dims,
        mock: opts?.mock,
      },
      opts?.timeoutMs,
    );
    spawned++;
    dims = res.dims;
    provider = res.provider;
    elapsedMs += res.elapsed_ms;
    const b64s = res.vectors_int8_b64 ?? [];
    const scales = res.scales ?? [];
    if (b64s.length !== chunk.length || scales.length !== chunk.length) {
      throw new Error(`onnx-worker returned ${b64s.length} vectors for ${chunk.length} items`);
    }
    for (let j = 0; j < b64s.length; j++) {
      vectors.push({ quant: decodeInt8Base64(b64s[j]!), scale: scales[j]! });
    }
  }

  return {
    model_id: modelId,
    dims,
    provider,
    vectors,
    elapsed_ms: Number(elapsedMs.toFixed(2)),
    subprocesses_spawned: spawned,
  };
}

export interface ClassifyBatchResult {
  model_id: string;
  provider: "onnx-cpu" | "mock-cpu";
  scores: Array<Record<string, number>>;
  elapsed_ms: number;
  subprocesses_spawned: number;
}

export async function classifyBatchViaSubprocess(
  modelId: string,
  items: string[],
  labels: string[],
  opts?: {
    modelsDir?: string;
    maxBatchSize?: number;
    maxLength?: number;
    mock?: boolean;
    timeoutMs?: number;
  },
): Promise<ClassifyBatchResult> {
  if (items.length === 0) {
    return {
      model_id: modelId,
      provider: opts?.mock ? "mock-cpu" : "onnx-cpu",
      scores: [],
      elapsed_ms: 0,
      subprocesses_spawned: 0,
    };
  }

  const chunkSize = Math.max(1, Math.min(opts?.maxBatchSize ?? HARD_MAX_BATCH, HARD_MAX_BATCH));
  const allowedRoot = resolveModelsDir(opts?.modelsDir);
  const modelDir = resolveModelDir(modelId, allowedRoot);
  const scores: Array<Record<string, number>> = [];
  let provider: "onnx-cpu" | "mock-cpu" = opts?.mock ? "mock-cpu" : "onnx-cpu";
  let elapsedMs = 0;
  let spawned = 0;

  for (let i = 0; i < items.length; i += chunkSize) {
    const chunk = items.slice(i, i + chunkSize);
    const res = await invokeOnnxWorker(
      {
        op: "classify",
        model_id: modelId,
        model_dir: modelDir,
        allowed_models_root: allowedRoot,
        items: chunk,
        labels,
        max_length: opts?.maxLength,
        mock: opts?.mock,
      },
      opts?.timeoutMs,
    );
    spawned++;
    provider = res.provider;
    elapsedMs += res.elapsed_ms;
    const chunkScores = res.scores ?? [];
    if (chunkScores.length !== chunk.length) {
      throw new Error(`onnx-worker returned ${chunkScores.length} score maps for ${chunk.length} items`);
    }
    scores.push(...chunkScores);
  }

  return {
    model_id: modelId,
    provider,
    scores,
    elapsed_ms: Number(elapsedMs.toFixed(2)),
    subprocesses_spawned: spawned,
  };
}

export async function runRawOnnxViaSubprocess(
  modelBytes: Uint8Array,
  rawVector: number[],
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<OnnxWorkerResponse> {
  return invokeOnnxWorker(
    {
      op: "raw_identity",
      model_id: "raw-identity-test",
      items: ["smoke"],
      model_bytes_b64: Buffer.from(modelBytes.buffer, modelBytes.byteOffset, modelBytes.byteLength).toString("base64"),
      raw_vector: rawVector,
    },
    timeoutMs,
  );
}
