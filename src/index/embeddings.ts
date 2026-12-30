export type EmbeddingBackend = "none" | "onnx-cpu" | "onnx-cuda" | "onnx-directml" | "custom";

export interface EmbeddingProvider {
  readonly backend: EmbeddingBackend;
  readonly dimensions: number;
  embed(text: string): Promise<Float32Array | null>;
}

/**
 * Default zero-AI provider: returns null so Cortex degrades seamlessly to SQLite FTS5 BM25 + graph.
 */
export class NullEmbeddingProvider implements EmbeddingProvider {
  readonly backend: EmbeddingBackend = "none";
  readonly dimensions = 0;

  async embed(_text: string): Promise<Float32Array | null> {
    return null;
  }
}

export class VectorDimensionMismatchError extends Error {
  constructor(expected: number, actual: number, context?: string) {
    const suffix = context ? ` (${context})` : "";
    super(`Vector dimension mismatch: expected ${expected}, got ${actual}${suffix}`);
    this.name = "VectorDimensionMismatchError";
  }
}

export function l2Normalize(vec: Float32Array): Float32Array {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i]!;
    sumSq += v * v;
  }
  if (!Number.isFinite(sumSq) || sumSq === 0) {
    return new Float32Array(vec.length);
  }
  const invNorm = 1 / Math.sqrt(sumSq);
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) {
    const val = vec[i]! * invNorm;
    out[i] = Number.isFinite(val) ? val : 0;
  }
  return out;
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    normA += a[i]! * a[i]!;
    normB += b[i]! * b[i]!;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (!Number.isFinite(denom) || denom === 0) return 0;
  const sim = dot / denom;
  return Number.isFinite(sim) ? sim : 0;
}

/** Symmetric per-vector int8 quantization: value ≈ quant[i] * scale. */
export function quantizeInt8(vec: Float32Array): { quant: Int8Array; scale: number } {
  const quant = new Int8Array(vec.length);
  let maxAbs = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i]!;
    if (!Number.isFinite(v)) continue;
    const abs = Math.abs(v);
    if (abs > maxAbs) maxAbs = abs;
  }
  if (maxAbs === 0) {
    return { quant, scale: 0 };
  }
  const scale = maxAbs / 127;
  const invScale = 127 / maxAbs;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i]!;
    if (!Number.isFinite(v)) {
      quant[i] = 0;
      continue;
    }
    const q = Math.round(v * invScale);
    quant[i] = q > 127 ? 127 : q < -127 ? -127 : q;
  }
  return { quant, scale };
}

export function dequantizeInt8(quant: Int8Array, scale: number): Float32Array {
  const out = new Float32Array(quant.length);
  if (!Number.isFinite(scale) || scale === 0) return out;
  for (let i = 0; i < quant.length; i++) {
    out[i] = quant[i]! * scale;
  }
  return out;
}

/**
 * Exact cosine similarity between two symmetrically quantized int8 vectors.
 * Throws VectorDimensionMismatchError if dimensions differ; returns 0 on zero-norm (never NaN).
 */
export function cosineInt8(
  a: Int8Array,
  scaleA: number,
  b: Int8Array,
  scaleB: number,
): number {
  if (a.length !== b.length) {
    throw new VectorDimensionMismatchError(a.length, b.length, "cosineInt8");
  }
  if (a.length === 0 || scaleA === 0 || scaleB === 0 || !Number.isFinite(scaleA) || !Number.isFinite(scaleB)) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const av = a[i]!;
    const bv = b[i]!;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (!Number.isFinite(denom) || denom === 0) return 0;
  const sim = dot / denom;
  if (!Number.isFinite(sim)) return 0;
  return sim > 1 ? 1 : sim < -1 ? -1 : sim;
}

export function encodeInt8Base64(arr: Int8Array): string {
  return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).toString("base64");
}

export function decodeInt8Base64(b64: string): Int8Array {
  const buf = Buffer.from(b64, "base64");
  const out = new Int8Array(buf.byteLength);
  out.set(new Int8Array(buf.buffer, buf.byteOffset, buf.byteLength));
  return out;
}

/**
 * Deterministic hashed bag-of-tokens + char-trigram projection for offline CPU test/mock mode ONLY.
 * Never represented as real neural ONNX embeddings.
 */
export function deterministicProject(text: string, dims: number): Float32Array {
  const vec = new Float32Array(dims);
  const cleaned = text.toLowerCase().normalize("NFKC").replace(/[^\p{L}\p{N}\s-]/gu, " ");
  const tokens = cleaned.split(/\s+/).filter(Boolean);
  const addFeature = (feat: string, weight: number) => {
    // FNV-1a 32-bit hash for deterministic cross-platform projection
    let h = 0x811c9dc5;
    for (let i = 0; i < feat.length; i++) {
      h ^= feat.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    const idx = (h >>> 0) % dims;
    const sign = ((h >>> 31) & 1) === 0 ? 1 : -1;
    vec[idx] = (vec[idx] ?? 0) + sign * weight;
  };

  for (const tok of tokens) {
    addFeature(`w:${tok}`, 1.0);
    if (tok.length >= 4) {
      for (let i = 0; i <= tok.length - 3; i++) {
        addFeature(`c:${tok.slice(i, i + 3)}`, 0.25);
      }
    }
  }
  return l2Normalize(vec);
}
