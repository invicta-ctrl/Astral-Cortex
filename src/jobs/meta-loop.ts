import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CortexIndex } from "../index/sqlite.js";
import { defaultAiSessionsDir } from "../ingest/adapters/index.js";
import {
  getCalibratedThresholds,
  LEARNING_EXPLORATION_RATE,
  LEARNING_HALF_LIFE_DAYS,
  LEARNING_MAX_GAIN,
} from "./recursive-learn.js";

export const SELF_LEARNING_STATE_MAX_BYTES = 2048;
export const SHADOW_LOG_DURATION_DAYS = 7;
const DAY_MS = 86_400_000;

export interface SelfLearningState {
  schema_version: "1.0.0";
  updated_at: string;
  mode: "shadow-log" | "active";
  auto_apply: boolean;
  shadow_started_at: string;
  shadow_until: string;
  verified_by_eval_golden: boolean;
  bounds: {
    max_gain: number;
    half_life_days: number;
    exploration_rate: number;
  };
  layers: {
    cortex: Record<string, unknown>;
    router: Record<string, unknown>;
    bridge: Record<string, unknown>;
    watchdog: Record<string, unknown>;
  };
}

export interface WriteSelfLearningStateOptions {
  /** Override directory holding `self-learning-state.json` (defaults to `<ai-sessions>/state`). */
  stateDir?: string;
  /** Optional explicit snapshot for Router bandit summary. */
  router?: Record<string, unknown>;
  /** Optional explicit snapshot for Bridge breaker health. */
  bridge?: Record<string, unknown>;
  /** Optional explicit snapshot for Watchdog idle/WAL metrics. */
  watchdog?: Record<string, unknown>;
  /** Optional read-only JSON file paths for cross-layer inputs. */
  routerStatePath?: string;
  bridgeStatePath?: string;
  watchdogStatePath?: string;
  nowMs?: number;
}

function readJsonObject(filePath: string | undefined): Record<string, unknown> {
  if (!filePath || !existsSync(filePath)) return {};
  try {
    const raw = readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function asRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : {};
}

function parseIsoOrFallback(val: unknown, fallback: string): string {
  if (typeof val !== "string") return fallback;
  const parsed = Date.parse(val);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : fallback;
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_COMPACT_ARRAY_ITEMS = 24;
const MAX_COMPACT_STRING_LEN = 80;
const MAX_COMPACT_DEPTH = 3;

function compactArray(input: readonly unknown[]): Array<string | number | boolean | null> {
  const out: Array<string | number | boolean | null> = [];
  for (const el of input) {
    if (out.length >= MAX_COMPACT_ARRAY_ITEMS) break;
    if (el === null || typeof el === "boolean") {
      out.push(el);
    } else if (typeof el === "number") {
      if (Number.isFinite(el)) out.push(el);
    } else if (typeof el === "string") {
      out.push(el.length <= MAX_COMPACT_STRING_LEN ? el : el.slice(0, MAX_COMPACT_STRING_LEN));
    }
  }
  return out;
}

function compactObject(input: Record<string, unknown>, maxKeys = 8, depth = 0): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const [rawKey, v] of Object.entries(input)) {
    if (count >= maxKeys) break;
    const k = rawKey.length <= 32 ? rawKey : rawKey.slice(0, 32);
    if (!k || FORBIDDEN_KEYS.has(k)) continue;
    if (v === null || typeof v === "boolean") {
      out[k] = v;
      count++;
    } else if (typeof v === "number") {
      if (Number.isFinite(v)) {
        out[k] = v;
        count++;
      }
    } else if (typeof v === "string") {
      out[k] = v.length <= MAX_COMPACT_STRING_LEN ? v : v.slice(0, MAX_COMPACT_STRING_LEN);
      count++;
    } else if (Array.isArray(v)) {
      out[k] = compactArray(v);
      count++;
    } else if (typeof v === "object" && depth < MAX_COMPACT_DEPTH) {
      out[k] = compactObject(v as Record<string, unknown>, maxKeys, depth + 1);
      count++;
    }
  }
  return out;
}

function resolveLayerSnapshot(
  explicit: Record<string, unknown> | undefined,
  statePath: string | undefined,
  existingLayer: unknown,
): Record<string, unknown> {
  if (explicit !== undefined) return compactObject(explicit);
  if (statePath !== undefined) {
    const fromFile = readJsonObject(statePath);
    if (Object.keys(fromFile).length > 0) return compactObject(fromFile);
  }
  return compactObject(asRecord(existingLayer));
}

/**
 * Aggregates cross-layer self-learning calibration state into `<stateDir>/self-learning-state.json`.
 * Strictly enforces `<= 2048` bytes and defaults to 7-day shadow-log mode (`auto_apply: false`).
 */
export function writeSelfLearningState(
  index: CortexIndex,
  opts: WriteSelfLearningStateOptions = {},
): { path: string; bytes: number; state: SelfLearningState } {
  const targetDir = opts.stateDir ?? join(defaultAiSessionsDir(), "state");
  mkdirSync(targetDir, { recursive: true });
  const filePath = join(targetDir, "self-learning-state.json");

  const nowMs = opts.nowMs ?? Date.now();
  const updatedAt = new Date(nowMs).toISOString();

  // Preserve existing shadow-log window, eval gate, and cross-layer snapshots when updating incrementally.
  const existing = readJsonObject(filePath);
  const existingLayers = asRecord(existing.layers);
  const shadowStartedAt = parseIsoOrFallback(existing.shadow_started_at, updatedAt);
  const defaultShadowUntil = new Date(Date.parse(shadowStartedAt) + SHADOW_LOG_DURATION_DAYS * DAY_MS).toISOString();
  const shadowUntil = parseIsoOrFallback(existing.shadow_until, defaultShadowUntil);
  const verifiedByEvalGolden = existing.verified_by_eval_golden === true;
  const autoApply = verifiedByEvalGolden && existing.auto_apply === true;
  const mode: SelfLearningState["mode"] = autoApply ? "active" : "shadow-log";

  const cal = getCalibratedThresholds(index, { nowMs });
  const cortexLayer: Record<string, unknown> = {
    gain: cal.gain,
    threshold_offset: cal.threshold_offset,
    pins: cal.pins,
    dismisses: cal.dismisses,
    effective_min_top1: cal.effective_min_top1,
    sync_meta: index.listSyncMeta(5000).length,
  };

  const routerLayer = resolveLayerSnapshot(opts.router, opts.routerStatePath, existingLayers.router);
  const bridgeLayer = resolveLayerSnapshot(opts.bridge, opts.bridgeStatePath, existingLayers.bridge);
  const watchdogLayer = resolveLayerSnapshot(opts.watchdog, opts.watchdogStatePath, existingLayers.watchdog);

  const state: SelfLearningState = {
    schema_version: "1.0.0",
    updated_at: updatedAt,
    mode,
    auto_apply: autoApply,
    shadow_started_at: shadowStartedAt,
    shadow_until: shadowUntil,
    verified_by_eval_golden: verifiedByEvalGolden,
    bounds: {
      max_gain: LEARNING_MAX_GAIN,
      half_life_days: LEARNING_HALF_LIFE_DAYS,
      exploration_rate: LEARNING_EXPLORATION_RATE,
    },
    layers: {
      cortex: cortexLayer,
      router: routerLayer,
      bridge: bridgeLayer,
      watchdog: watchdogLayer,
    },
  };

  // Enforce hard <= 2048 byte budget: minify first to keep cross-layer snapshots, then drop optional layers if still over.
  let json = JSON.stringify(state, null, 2) + "\n";
  if (Buffer.byteLength(json, "utf8") > SELF_LEARNING_STATE_MAX_BYTES) {
    json = JSON.stringify(state) + "\n";
  }
  if (Buffer.byteLength(json, "utf8") > SELF_LEARNING_STATE_MAX_BYTES) {
    state.layers.router = {};
    state.layers.bridge = {};
    state.layers.watchdog = {};
    json = JSON.stringify(state) + "\n";
  }
  const bytes = Buffer.byteLength(json, "utf8");
  if (bytes > SELF_LEARNING_STATE_MAX_BYTES) {
    throw new Error(`self-learning-state.json exceeds ${SELF_LEARNING_STATE_MAX_BYTES} byte hard cap (${bytes} bytes)`);
  }

  const tmp = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmp, json, "utf8");
  renameSync(tmp, filePath);

  return {
    path: filePath,
    bytes,
    state,
  };
}
