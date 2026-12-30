import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { z } from "zod";

export const JOB_NAMES = [
  "unpack",
  "normalize",
  "embed",
  "tag",
  "link",
  "folio-draft",
  "resume",
] as const;

export type JobName = (typeof JOB_NAMES)[number];

export const BASE_JOB_MODES = ["single", "hybrid", "cloud", "rules", "off"] as const;
export type BaseJobMode = (typeof BASE_JOB_MODES)[number];
export type JobMode = BaseJobMode | `agent:${string}`;

export const JobModeSchema = z.union([
  z.enum(BASE_JOB_MODES),
  z.string().regex(/^agent:[a-z0-9][a-z0-9_-]*$/i, "agent slot mode must look like agent:<slot>"),
]);

export const JobFallbackSchema = z.enum(["rules", "off"]);
export type JobFallback = z.infer<typeof JobFallbackSchema>;

export const JobEntrySchema = z.object({
  mode: JobModeSchema,
  model: z.string().min(1).optional(),
  en_model: z.string().min(1).optional(),
  tl_model: z.string().min(1).optional(),
  fallback: JobFallbackSchema.default("rules"),
  skip_tags: z.array(z.string().min(1)).optional(),
});

export type JobEntryConfig = z.infer<typeof JobEntrySchema>;

export const OnnxRuntimePolicySchema = z.object({
  provider: z.literal("cpu"),
  gpu_allowed: z.literal(false),
  intra_op_num_threads: z.number().int().min(1).max(4),
  inter_op_num_threads: z.number().int().min(1).max(2),
  subprocess_only: z.literal(true),
});

export type OnnxRuntimePolicy = z.infer<typeof OnnxRuntimePolicySchema>;

export const CalibrationPolicySchema = z.object({
  min_top1: z.number().min(0).max(1),
  min_margin: z.number().min(0).max(1),
  abstain_label: z.literal("abstain"),
});

export type CalibrationPolicy = z.infer<typeof CalibrationPolicySchema>;

export const JobRoutingConfigSchema = z.object({
  schema_version: z.string().default("1.0.0"),
  cooldown_ms: z.number().int().min(1_000).max(86_400_000).default(600_000),
  max_batch_size: z.number().int().min(1).max(50).default(50),
  active_embedding_model: z.string().min(1).default("granite-embedding-97m-multilingual-r2"),
  onnx_runtime: OnnxRuntimePolicySchema.optional(),
  calibration: CalibrationPolicySchema.optional(),
  jobs: z.object({
    unpack: JobEntrySchema,
    normalize: JobEntrySchema,
    embed: JobEntrySchema,
    tag: JobEntrySchema,
    link: JobEntrySchema,
    "folio-draft": JobEntrySchema,
    resume: JobEntrySchema,
  }),
});

export type JobRoutingConfig = z.infer<typeof JobRoutingConfigSchema>;

export const DEFAULT_ONNX_RUNTIME_POLICY: OnnxRuntimePolicy = {
  provider: "cpu",
  gpu_allowed: false,
  intra_op_num_threads: 2,
  inter_op_num_threads: 1,
  subprocess_only: true,
};

export const DEFAULT_CALIBRATION_POLICY: CalibrationPolicy = {
  min_top1: 0.65,
  min_margin: 0.15,
  abstain_label: "abstain",
};

export const DEFAULT_JOB_ROUTING_CONFIG: JobRoutingConfig = {
  schema_version: "1.0.0",
  cooldown_ms: 600_000,
  max_batch_size: 50,
  active_embedding_model: "granite-embedding-97m-multilingual-r2",
  onnx_runtime: DEFAULT_ONNX_RUNTIME_POLICY,
  calibration: DEFAULT_CALIBRATION_POLICY,
  jobs: {
    unpack: { mode: "rules", fallback: "rules" },
    normalize: { mode: "hybrid", fallback: "rules" },
    embed: { mode: "single", model: "granite-embedding-97m-multilingual-r2", fallback: "off", skip_tags: ["layer:tool"] },
    tag: {
      mode: "hybrid",
      en_model: "gliclass-edge-v3.0",
      tl_model: "granite-embedding-97m-multilingual-r2",
      fallback: "rules",
    },
    link: { mode: "hybrid", fallback: "rules" },
    "folio-draft": { mode: "rules", fallback: "off" },
    resume: { mode: "rules", fallback: "off" },
  },
};

/** Hard 0% GPU enforcement options for every onnxruntime-node InferenceSession.create call. */
export const CPU_ONLY_SESSION_OPTIONS = Object.freeze({
  executionProviders: ["cpu"] as const,
  intraOpNumThreads: 2,
  interOpNumThreads: 1,
  executionMode: "sequential" as const,
  graphOptimizationLevel: "all" as const,
  enableCpuMemArena: false,
  enableMemPattern: true,
});

export interface PinnedModelArtifact {
  url: string;
  localName: string;
}

export interface PinnedModelSpec {
  id: string;
  kind: "embedding" | "classifier";
  license: "Apache-2.0" | "MIT";
  hfRepo: string;
  onnxFile: string;
  tokenizerRepo: string;
  dims: number;
  maxLength: number;
  pooling: "cls" | "direct" | "sigmoid";
  languages: "multilingual" | "en";
  promptFirst?: boolean;
  /** Optional per-model trailing special token swap (e.g. Granite sot_eot). */
  replaceTrailingToken?: { from: number; to: number };
  /** Optional per-model attention-sink outlier dims zeroed prior to L2 norm & int8 quant. */
  zeroOutDims?: number[];
  artifacts: PinnedModelArtifact[];
}

export const GRANITE_MODEL_ID = "granite-embedding-97m-multilingual-r2";
export const GLICLASS_MODEL_ID = "gliclass-edge-v3.0";
export const POTION_MODEL_ID = "potion-retrieval-32m";

export const PINNED_MODELS: Record<string, PinnedModelSpec> = {
  [GRANITE_MODEL_ID]: {
    id: GRANITE_MODEL_ID,
    kind: "embedding",
    license: "Apache-2.0",
    hfRepo: "onnx-community/granite-embedding-97m-multilingual-r2-ONNX",
    onnxFile: "model_int8.onnx",
    tokenizerRepo: "onnx-community/granite-embedding-97m-multilingual-r2-ONNX",
    dims: 384,
    maxLength: 512,
    pooling: "cls",
    languages: "multilingual",
    // Granite 97M r2 ModernBERT expects sot_eot [179934, ..., 179935] and has an attention-sink outlier at dim 351.
    replaceTrailingToken: { from: 179938, to: 179935 },
    zeroOutDims: [351],
    artifacts: [
      {
        url: "https://huggingface.co/onnx-community/granite-embedding-97m-multilingual-r2-ONNX/resolve/main/onnx/model_int8.onnx",
        localName: "model_int8.onnx",
      },
      {
        url: "https://huggingface.co/onnx-community/granite-embedding-97m-multilingual-r2-ONNX/resolve/main/tokenizer.json",
        localName: "tokenizer.json",
      },
      {
        url: "https://huggingface.co/onnx-community/granite-embedding-97m-multilingual-r2-ONNX/resolve/main/tokenizer_config.json",
        localName: "tokenizer_config.json",
      },
    ],
  },
  [GLICLASS_MODEL_ID]: {
    id: GLICLASS_MODEL_ID,
    kind: "classifier",
    license: "Apache-2.0",
    hfRepo: "cnmoro/gliclass-edge-v3.0-onnx",
    onnxFile: "model_i8.onnx",
    tokenizerRepo: "knowledgator/gliclass-edge-v3.0",
    dims: 0,
    maxLength: 512,
    pooling: "sigmoid",
    languages: "en",
    promptFirst: true,
    artifacts: [
      {
        url: "https://huggingface.co/cnmoro/gliclass-edge-v3.0-onnx/resolve/main/model_i8.onnx",
        localName: "model_i8.onnx",
      },
      {
        url: "https://huggingface.co/knowledgator/gliclass-edge-v3.0/resolve/main/tokenizer.json",
        localName: "tokenizer.json",
      },
      {
        url: "https://huggingface.co/knowledgator/gliclass-edge-v3.0/resolve/main/tokenizer_config.json",
        localName: "tokenizer_config.json",
      },
    ],
  },
  [POTION_MODEL_ID]: {
    id: POTION_MODEL_ID,
    kind: "embedding",
    license: "MIT",
    hfRepo: "minishlab/potion-retrieval-32m-onnx",
    onnxFile: "model.onnx",
    tokenizerRepo: "minishlab/potion-retrieval-32m-onnx",
    dims: 512,
    maxLength: 512,
    pooling: "direct",
    languages: "en",
    artifacts: [
      {
        url: "https://huggingface.co/minishlab/potion-retrieval-32m-onnx/resolve/main/model.onnx",
        localName: "model.onnx",
      },
      {
        url: "https://huggingface.co/minishlab/potion-retrieval-32m-onnx/resolve/main/tokenizer.json",
        localName: "tokenizer.json",
      },
      {
        url: "https://huggingface.co/minishlab/potion-retrieval-32m-onnx/resolve/main/tokenizer_config.json",
        localName: "tokenizer_config.json",
      },
    ],
  },
};

const SAFE_MODEL_ID_RE = /^[a-z0-9][a-z0-9._-]*$/i;

export function assertValidPinnedModelId(modelId: string): string {
  if (!SAFE_MODEL_ID_RE.test(modelId) || !Object.hasOwn(PINNED_MODELS, modelId)) {
    throw new Error(`Invalid or unpinned model_id: "${modelId}"`);
  }
  return modelId;
}

export function resolveAiSessionsStateDir(override?: string): string {
  if (override) return resolve(override);
  if (process.env.ASTRAL_AI_SESSIONS_DIR) return join(resolve(process.env.ASTRAL_AI_SESSIONS_DIR), "state");
  const localAppData = process.env.LOCALAPPDATA ?? join(process.env.USERPROFILE ?? process.cwd(), ".local", "share");
  return resolve(localAppData, "Astral", "Cortex", "state");
}

export function resolveJobRoutingPath(overridePath?: string): string {
  if (overridePath) return resolve(overridePath);
  if (process.env.ASTRAL_JOB_ROUTING_PATH) return resolve(process.env.ASTRAL_JOB_ROUTING_PATH);
  return join(resolveAiSessionsStateDir(), "job-routing.json");
}

export function resolveModelsDir(overrideDir?: string): string {
  if (overrideDir) return resolve(overrideDir);
  if (process.env.ASTRAL_CORTEX_MODELS_DIR) return resolve(process.env.ASTRAL_CORTEX_MODELS_DIR);
  const localAppData = process.env.LOCALAPPDATA ?? join(process.env.USERPROFILE ?? process.cwd(), ".local", "share");
  return resolve(localAppData, "Astral", "Cortex", "models");
}

/**
 * Safely resolves a model directory under `modelsDir` (rejects traversal & unpinned IDs).
 */
export function resolveModelDir(modelId: string, modelsDir?: string): string {
  assertValidPinnedModelId(modelId);
  const base = resolveModelsDir(modelsDir);
  const target = resolve(base, modelId);
  const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  if (!norm(target).startsWith(norm(base) + sep)) {
    throw new Error(`Model path escapes models root: "${modelId}"`);
  }
  return target;
}

/**
 * Validates that a worker-supplied `model_dir` belongs to the pinned `model_id` and has no path traversal.
 */
export function assertSafeModelDir(modelId: string, modelDir: string, allowedRoot?: string): string {
  assertValidPinnedModelId(modelId);
  if (!modelDir || modelDir.includes("\0")) {
    throw new Error(`Invalid model_dir for "${modelId}"`);
  }
  const resolved = resolve(modelDir);
  const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  if (norm(basename(resolved)) !== norm(modelId)) {
    throw new Error(`model_dir leaf does not match pinned model_id "${modelId}"`);
  }
  if (allowedRoot) {
    const base = resolve(allowedRoot);
    if (!norm(resolved).startsWith(norm(base) + sep)) {
      throw new Error(`model_dir escapes allowed models root for "${modelId}"`);
    }
  }
  return resolved;
}

export function parseAgentSlot(mode: string): string | null {
  if (mode.startsWith("agent:")) return mode.slice("agent:".length);
  return null;
}

/**
 * Hot-reloads job-routing.json whenever its mtimeMs changes, without restarting the daemon.
 * Missing or malformed config safely falls back to DEFAULT_JOB_ROUTING_CONFIG.
 */
export class JobConfigManager {
  readonly path: string;
  private cached: JobRoutingConfig = DEFAULT_JOB_ROUTING_CONFIG;
  private lastMtimeMs: number | null = null;
  private reloadCount = 0;
  private lastWarning: string | null = null;

  constructor(configPath?: string) {
    this.path = resolveJobRoutingPath(configPath);
    this.getConfig();
  }

  getConfig(): JobRoutingConfig {
    if (!existsSync(this.path)) {
      if (this.lastMtimeMs !== null) {
        this.lastMtimeMs = null;
        this.cached = DEFAULT_JOB_ROUTING_CONFIG;
        this.reloadCount++;
      }
      this.lastWarning = null;
      return this.cached;
    }

    let mtimeMs: number;
    try {
      mtimeMs = statSync(this.path).mtimeMs;
    } catch {
      return this.cached;
    }

    if (this.lastMtimeMs === mtimeMs) {
      return this.cached;
    }

    try {
      const raw = readFileSync(this.path, "utf8").replace(/^\uFEFF/, "");
      const parsed = JSON.parse(raw);
      const validated = JobRoutingConfigSchema.safeParse(parsed);
      if (!validated.success) {
        this.lastWarning = `Invalid job-routing.json schema: ${validated.error.issues.map((i) => i.message).join("; ")}`;
        this.lastMtimeMs = mtimeMs;
        return this.cached;
      }
      this.cached = validated.data;
      this.lastMtimeMs = mtimeMs;
      this.lastWarning = null;
      this.reloadCount++;
    } catch (err) {
      this.lastWarning = `Failed reading job-routing.json: ${err instanceof Error ? err.message : String(err)}`;
      this.lastMtimeMs = mtimeMs;
    }
    return this.cached;
  }

  getMeta(): { path: string; exists: boolean; mtime_ms: number | null; reload_count: number; warning: string | null } {
    this.getConfig();
    return {
      path: this.path,
      exists: existsSync(this.path),
      mtime_ms: this.lastMtimeMs,
      reload_count: this.reloadCount,
      warning: this.lastWarning,
    };
  }
}
