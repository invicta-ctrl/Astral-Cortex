import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Tokenizer } from "@huggingface/tokenizers";
import * as ort from "onnxruntime-node";
import {
  deterministicProject,
  encodeInt8Base64,
  l2Normalize,
  quantizeInt8,
} from "../index/embeddings.js";
import {
  assertSafeModelDir,
  CPU_ONLY_SESSION_OPTIONS,
  PINNED_MODELS,
  type PinnedModelSpec,
} from "./config.js";

export interface OnnxWorkerRequest {
  op: "embed" | "classify" | "raw_identity";
  model_id: string;
  model_dir?: string;
  allowed_models_root?: string;
  items: string[];
  labels?: string[];
  max_length?: number;
  dims?: number;
  mock?: boolean;
  /** Inline ONNX protobuf bytes (base64) for op="raw_identity" CPU smoke verification. */
  model_bytes_b64?: string;
  /** Optional raw float vector for op="raw_identity". */
  raw_vector?: number[];
}

export interface OnnxWorkerResponse {
  ok: boolean;
  model_id: string;
  dims: number;
  provider: "onnx-cpu" | "mock-cpu";
  elapsed_ms: number;
  vectors_int8_b64?: string[];
  scales?: number[];
  scores?: Array<Record<string, number>>;
  raw_output?: number[];
  session_options?: {
    executionProviders: string[];
    intraOpNumThreads: number;
    interOpNumThreads: number;
  };
  error?: string;
}

function buildSessionOptions(): ort.InferenceSession.SessionOptions {
  return {
    executionProviders: [...CPU_ONLY_SESSION_OPTIONS.executionProviders],
    intraOpNumThreads: CPU_ONLY_SESSION_OPTIONS.intraOpNumThreads,
    interOpNumThreads: CPU_ONLY_SESSION_OPTIONS.interOpNumThreads,
    executionMode: CPU_ONLY_SESSION_OPTIONS.executionMode,
    graphOptimizationLevel: CPU_ONLY_SESSION_OPTIONS.graphOptimizationLevel,
    enableCpuMemArena: CPU_ONLY_SESSION_OPTIONS.enableCpuMemArena,
    enableMemPattern: CPU_ONLY_SESSION_OPTIONS.enableMemPattern,
  };
}

function sigmoid(x: number): number {
  if (!Number.isFinite(x)) return 0;
  if (x >= 40) return 1;
  if (x <= -40) return 0;
  return 1 / (1 + Math.exp(-x));
}

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", reject);
  });
}

function writeAndExit(payload: OnnxWorkerResponse, code: number): void {
  process.stdout.write(JSON.stringify(payload) + "\n", () => {
    process.exit(code);
  });
}

interface LoadedTokenizer {
  tokenizer: Tokenizer;
  padId: number;
}

function resolvePadId(
  tokenizer: Tokenizer,
  tokJson: Record<string, unknown>,
  tokCfg: Record<string, unknown>,
): number {
  const padding = tokJson.padding as { pad_id?: unknown } | undefined;
  if (padding && typeof padding.pad_id === "number" && Number.isInteger(padding.pad_id) && padding.pad_id >= 0) {
    return padding.pad_id;
  }
  const rawPadToken = tokCfg.pad_token;
  const padTokenStr =
    typeof rawPadToken === "string"
      ? rawPadToken
      : rawPadToken && typeof rawPadToken === "object" && typeof (rawPadToken as { content?: unknown }).content === "string"
        ? (rawPadToken as { content: string }).content
        : null;
  if (padTokenStr) {
    const id = tokenizer.token_to_id(padTokenStr);
    if (typeof id === "number" && id >= 0) return id;
  }
  for (const candidate of ["<|endoftext|>", "<pad>", "[PAD]"]) {
    const id = tokenizer.token_to_id(candidate);
    if (typeof id === "number" && id >= 0) return id;
  }
  return 0;
}

function loadTokenizer(modelDir: string): LoadedTokenizer {
  const tokPath = join(modelDir, "tokenizer.json");
  if (!existsSync(tokPath)) {
    throw new Error(`Missing tokenizer.json in ${modelDir}`);
  }
  const tokJson = JSON.parse(readFileSync(tokPath, "utf8")) as Record<string, unknown>;
  const cfgPath = join(modelDir, "tokenizer_config.json");
  const tokCfg = existsSync(cfgPath)
    ? (JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>)
    : {};
  const tokenizer = new Tokenizer(tokJson, tokCfg);
  const padId = resolvePadId(tokenizer, tokJson, tokCfg);
  return { tokenizer, padId };
}

function resolveOnnxPath(modelId: string, modelDir: string): string {
  const spec = PINNED_MODELS[modelId];
  const candidates = [
    spec ? join(modelDir, spec.onnxFile) : "",
    spec ? join(modelDir, "onnx", spec.onnxFile) : "",
    join(modelDir, "model_int8.onnx"),
    join(modelDir, "model_i8.onnx"),
    join(modelDir, "model.onnx"),
    join(modelDir, "onnx", "model_int8.onnx"),
    join(modelDir, "onnx", "model.onnx"),
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error(`Missing ONNX model file for ${modelId} in ${modelDir}`);
}

function buildPaddedBatchTensors(
  loaded: LoadedTokenizer,
  texts: string[],
  maxLength: number,
  inputNames: readonly string[],
  spec?: PinnedModelSpec,
): { feeds: Record<string, ort.Tensor>; batchSize: number; seqLen: number } {
  const { tokenizer, padId } = loaded;
  const encodings = texts.map((text) => {
    const enc = tokenizer.encode(text, {
      add_special_tokens: true,
      truncation: true,
      max_length: maxLength,
      return_token_type_ids: inputNames.includes("token_type_ids"),
    });
    if (spec?.replaceTrailingToken && enc.ids.length > 0) {
      const last = enc.ids.length - 1;
      if (enc.ids[last] === spec.replaceTrailingToken.from) {
        enc.ids[last] = spec.replaceTrailingToken.to;
      }
    }
    return enc;
  });

  let seqLen = 1;
  for (const enc of encodings) {
    if (enc.ids.length > seqLen) seqLen = enc.ids.length;
  }
  if (seqLen > maxLength) seqLen = maxLength;

  const batchSize = encodings.length;
  const total = batchSize * seqLen;
  const inputIds = new BigInt64Array(total);
  const attentionMask = new BigInt64Array(total);
  const tokenTypeIds = new BigInt64Array(total);

  for (let b = 0; b < batchSize; b++) {
    const enc = encodings[b]!;
    const len = Math.min(enc.ids.length, seqLen);
    const offset = b * seqLen;
    for (let t = 0; t < len; t++) {
      inputIds[offset + t] = BigInt(enc.ids[t]!);
      attentionMask[offset + t] = BigInt(enc.attention_mask[t] ?? 1);
      if (enc.token_type_ids) {
        tokenTypeIds[offset + t] = BigInt(enc.token_type_ids[t] ?? 0);
      }
    }
    for (let t = len; t < seqLen; t++) {
      inputIds[offset + t] = BigInt(padId);
      attentionMask[offset + t] = 0n;
      tokenTypeIds[offset + t] = 0n;
    }
  }

  const feeds: Record<string, ort.Tensor> = {};
  if (inputNames.includes("input_ids")) {
    feeds.input_ids = new ort.Tensor("int64", inputIds, [batchSize, seqLen]);
  }
  if (inputNames.includes("attention_mask")) {
    feeds.attention_mask = new ort.Tensor("int64", attentionMask, [batchSize, seqLen]);
  }
  if (inputNames.includes("token_type_ids")) {
    feeds.token_type_ids = new ort.Tensor("int64", tokenTypeIds, [batchSize, seqLen]);
  }
  return { feeds, batchSize, seqLen };
}

function applyZeroOutDims(raw: Float32Array, spec?: PinnedModelSpec): Float32Array {
  if (!spec?.zeroOutDims || spec.zeroOutDims.length === 0) return raw;
  const copy = new Float32Array(raw.length);
  copy.set(raw);
  for (const d of spec.zeroOutDims) {
    if (d >= 0 && d < copy.length) copy[d] = 0;
  }
  return copy;
}

async function handleEmbedReal(req: OnnxWorkerRequest): Promise<OnnxWorkerResponse> {
  const start = performance.now();
  const modelDir = assertSafeModelDir(req.model_id, req.model_dir ?? "", req.allowed_models_root);
  const spec = PINNED_MODELS[req.model_id];
  const maxLength = req.max_length ?? spec?.maxLength ?? 512;
  const onnxPath = resolveOnnxPath(req.model_id, modelDir);
  const loadedTok = loadTokenizer(modelDir);

  const session = await ort.InferenceSession.create(onnxPath, buildSessionOptions());
  try {
    const vectorsInt8B64: string[] = [];
    const scales: number[] = [];
    let dims = req.dims ?? spec?.dims ?? 0;

    const { feeds, batchSize } = buildPaddedBatchTensors(loadedTok, req.items, maxLength, session.inputNames, spec);
    const outputs = await session.run(feeds);

    const directTensor = outputs.embeddings ?? outputs.sentence_embedding ?? outputs.pooler_output;
    const hiddenTensor = outputs.last_hidden_state ?? Object.values(outputs)[0];
    if (!directTensor && !hiddenTensor) {
      throw new Error(`ONNX model ${req.model_id} returned no usable output tensor`);
    }

    if (directTensor && directTensor.dims.length === 2) {
      dims = Number(directTensor.dims[1]);
      const data = directTensor.data as Float32Array;
      for (let b = 0; b < batchSize; b++) {
        const cleaned = applyZeroOutDims(data.subarray(b * dims, (b + 1) * dims), spec);
        const norm = l2Normalize(cleaned);
        const q = quantizeInt8(norm);
        vectorsInt8B64.push(encodeInt8Base64(q.quant));
        scales.push(q.scale);
      }
    } else if (hiddenTensor && hiddenTensor.dims.length === 3) {
      // CLS pooling: last_hidden_state[:, 0] + optional per-model sink-dim zeroing + L2 normalize
      const seqLen = Number(hiddenTensor.dims[1]);
      dims = Number(hiddenTensor.dims[2]);
      const data = hiddenTensor.data as Float32Array;
      for (let b = 0; b < batchSize; b++) {
        const clsOffset = b * seqLen * dims;
        const cleaned = applyZeroOutDims(data.subarray(clsOffset, clsOffset + dims), spec);
        const norm = l2Normalize(cleaned);
        const q = quantizeInt8(norm);
        vectorsInt8B64.push(encodeInt8Base64(q.quant));
        scales.push(q.scale);
      }
    } else {
      throw new Error(`Unsupported embedding output shape: ${JSON.stringify(hiddenTensor?.dims)}`);
    }

    return {
      ok: true,
      model_id: req.model_id,
      dims,
      provider: "onnx-cpu",
      elapsed_ms: Number((performance.now() - start).toFixed(2)),
      vectors_int8_b64: vectorsInt8B64,
      scales,
      session_options: {
        executionProviders: [...CPU_ONLY_SESSION_OPTIONS.executionProviders],
        intraOpNumThreads: CPU_ONLY_SESSION_OPTIONS.intraOpNumThreads,
        interOpNumThreads: CPU_ONLY_SESSION_OPTIONS.interOpNumThreads,
      },
    };
  } finally {
    await session.release();
  }
}

async function handleClassifyReal(req: OnnxWorkerRequest): Promise<OnnxWorkerResponse> {
  const start = performance.now();
  const modelDir = assertSafeModelDir(req.model_id, req.model_dir ?? "", req.allowed_models_root);
  const spec = PINNED_MODELS[req.model_id];
  const labels = req.labels ?? [];
  if (labels.length === 0) {
    throw new Error("classify requires non-empty labels");
  }
  const maxLength = req.max_length ?? spec?.maxLength ?? 512;
  const onnxPath = resolveOnnxPath(req.model_id, modelDir);
  const loadedTok = loadTokenizer(modelDir);

  const session = await ort.InferenceSession.create(onnxPath, buildSessionOptions());
  try {
    // GLiClass prompt_first: true format
    const prefix = labels.map((l) => `<<LABEL>>${l}`).join("") + "<<SEP>>";
    const prompts = req.items.map((text) => `${prefix}${text}`);
    const scores: Array<Record<string, number>> = [];

    for (const prompt of prompts) {
      const { feeds } = buildPaddedBatchTensors(loadedTok, [prompt], maxLength, session.inputNames, spec);
      const outputs = await session.run(feeds);
      const logitsTensor = outputs.logits ?? Object.values(outputs)[0];
      if (!logitsTensor) {
        throw new Error(`ONNX classifier ${req.model_id} returned no logits tensor`);
      }
      const logits = logitsTensor.data as Float32Array;
      const entry: Record<string, number> = {};
      for (let i = 0; i < labels.length; i++) {
        entry[labels[i]!] = sigmoid(Number(logits[i] ?? -20));
      }
      scores.push(entry);
    }

    return {
      ok: true,
      model_id: req.model_id,
      dims: labels.length,
      provider: "onnx-cpu",
      elapsed_ms: Number((performance.now() - start).toFixed(2)),
      scores,
      session_options: {
        executionProviders: [...CPU_ONLY_SESSION_OPTIONS.executionProviders],
        intraOpNumThreads: CPU_ONLY_SESSION_OPTIONS.intraOpNumThreads,
        interOpNumThreads: CPU_ONLY_SESSION_OPTIONS.interOpNumThreads,
      },
    };
  } finally {
    await session.release();
  }
}

async function handleRawIdentity(req: OnnxWorkerRequest): Promise<OnnxWorkerResponse> {
  const start = performance.now();
  if (!req.model_bytes_b64) {
    throw new Error("raw_identity requires model_bytes_b64");
  }
  const bytes = Buffer.from(req.model_bytes_b64, "base64");
  const values = req.raw_vector ?? [1, 2, 3];
  const session = await ort.InferenceSession.create(bytes, buildSessionOptions());
  try {
    const inputName = session.inputNames[0] ?? "x";
    const outputName = session.outputNames[0] ?? "y";
    const tensor = new ort.Tensor("float32", new Float32Array(values), [1, values.length]);
    const outputs = await session.run({ [inputName]: tensor });
    const out = outputs[outputName];
    if (!out) throw new Error(`Missing output tensor ${outputName}`);
    return {
      ok: true,
      model_id: req.model_id,
      dims: values.length,
      provider: "onnx-cpu",
      elapsed_ms: Number((performance.now() - start).toFixed(2)),
      raw_output: Array.from(out.data as Float32Array),
      session_options: {
        executionProviders: [...CPU_ONLY_SESSION_OPTIONS.executionProviders],
        intraOpNumThreads: CPU_ONLY_SESSION_OPTIONS.intraOpNumThreads,
        interOpNumThreads: CPU_ONLY_SESSION_OPTIONS.interOpNumThreads,
      },
    };
  } finally {
    await session.release();
  }
}

function handleMock(req: OnnxWorkerRequest): OnnxWorkerResponse {
  const start = performance.now();
  const spec = PINNED_MODELS[req.model_id];
  if (req.op === "classify") {
    const labels = req.labels ?? [];
    const scores = req.items.map((text) => {
      const lower = text.toLowerCase();
      const out: Record<string, number> = {};
      for (const l of labels) {
        const key = l.toLowerCase().replace(/-/g, " ");
        out[l] = lower.includes(key) || lower.includes(l.toLowerCase()) ? 0.88 : 0.12;
      }
      return out;
    });
    return {
      ok: true,
      model_id: req.model_id,
      dims: labels.length,
      provider: "mock-cpu",
      elapsed_ms: Number((performance.now() - start).toFixed(2)),
      scores,
      session_options: {
        executionProviders: [...CPU_ONLY_SESSION_OPTIONS.executionProviders],
        intraOpNumThreads: CPU_ONLY_SESSION_OPTIONS.intraOpNumThreads,
        interOpNumThreads: CPU_ONLY_SESSION_OPTIONS.interOpNumThreads,
      },
    };
  }

  const dims = req.dims ?? (spec?.dims && spec.dims > 0 ? spec.dims : 384);
  const vectorsInt8B64: string[] = [];
  const scales: number[] = [];
  for (const item of req.items) {
    const vec = deterministicProject(item, dims);
    const q = quantizeInt8(vec);
    vectorsInt8B64.push(encodeInt8Base64(q.quant));
    scales.push(q.scale);
  }
  return {
    ok: true,
    model_id: req.model_id,
    dims,
    provider: "mock-cpu",
    elapsed_ms: Number((performance.now() - start).toFixed(2)),
    vectors_int8_b64: vectorsInt8B64,
    scales,
    session_options: {
      executionProviders: [...CPU_ONLY_SESSION_OPTIONS.executionProviders],
      intraOpNumThreads: CPU_ONLY_SESSION_OPTIONS.intraOpNumThreads,
      interOpNumThreads: CPU_ONLY_SESSION_OPTIONS.interOpNumThreads,
    },
  };
}

async function main(): Promise<void> {
  const raw = await readStdin();
  if (!raw.trim()) {
    throw new Error("onnx-worker received empty stdin payload");
  }
  const req = JSON.parse(raw) as OnnxWorkerRequest;
  if (!req || !Array.isArray(req.items)) {
    throw new Error("onnx-worker request.items must be an array");
  }
  if (req.items.length > 50) {
    throw new Error(`onnx-worker batch size ${req.items.length} exceeds hard cap of 50`);
  }
  let res: OnnxWorkerResponse;
  if (req.op === "raw_identity") {
    res = await handleRawIdentity(req);
  } else if (req.mock) {
    res = handleMock(req);
  } else if (req.op === "embed") {
    res = await handleEmbedReal(req);
  } else if (req.op === "classify") {
    res = await handleClassifyReal(req);
  } else {
    throw new Error(`Unsupported op: ${String(req.op)}`);
  }
  writeAndExit(res, 0);
}

main().catch((err) => {
  const payload: OnnxWorkerResponse = {
    ok: false,
    model_id: "unknown",
    dims: 0,
    provider: "onnx-cpu",
    elapsed_ms: 0,
    error: err instanceof Error ? err.message : String(err),
  };
  writeAndExit(payload, 1);
});
