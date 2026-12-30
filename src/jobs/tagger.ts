import { cosineInt8, quantizeInt8 } from "../index/embeddings.js";
import type { FolioIntent } from "../types.js";
import { GLICLASS_MODEL_ID, GRANITE_MODEL_ID } from "./config.js";
import { classifyBatchViaSubprocess, embedBatchViaSubprocess, hasModelArtifacts } from "./onnx-client.js";

export type LanguageBucket = "en" | "tl-mixed";

export const INTENT_LABELS = [
  "decision",
  "architecture",
  "project",
  "preference",
  "research",
  "procedure",
  "journal",
  "reference",
] as const;

export type CoreIntentLabel = (typeof INTENT_LABELS)[number];

export const DOMAIN_LABELS = [
  "civil-engineering",
  "structural-engineering",
  "business-ops",
  "event-safety",
  "software-architecture",
  "finance-ops",
] as const;

export type CoreDomainLabel = (typeof DOMAIN_LABELS)[number];

export const ALL_TAXONOMY_LABELS = [...INTENT_LABELS, ...DOMAIN_LABELS] as const; // 14 <= 15

export const CALIBRATION_MIN_TOP1 = 0.65;
export const CALIBRATION_MIN_MARGIN = 0.15;

const UNAMBIGUOUS_TAGALOG_MARKERS = new Set([
  "po", "salamat", "paki", "tara", "muna", "sobrang", "nakita", "bukas", "yung", "ung",
  "naman", "kasi", "mga", "hindi", "kailangan", "pwede", "ako", "ikaw", "siya", "kami",
  "tayo", "sila", "bakit", "paano", "ano", "ko", "ito", "iyon", "walang", "merong",
  "meron", "wala", "talaga", "kain", "ngayon", "kahapon", "mamaya", "kanina", "tuloy",
  "siguro", "namin", "natin", "niya", "tapos", "kapag", "habang", "gawa", "gawin",
]);

const GENERAL_TAGALOG_MARKERS = new Set([
  "ang", "ng", "sa", "mo", "lang", "ba", "na", "pa", "din", "rin", "pero", "para",
  "dito", "doon", "gusto", "dapat", "sobra", "grabe", "pag", "ayos", "sige", "oo", "di",
]);

/**
 * 0-ms Filipino/Taglish language detector.
 * Returns "tl-mixed" on:
 * - any `paki-` prefix token (e.g. "paki-review"),
 * - conversational "(okay|ok|sige|ayos) lang",
 * - >= 1 unambiguous Filipino marker, OR
 * - >= 2 general Filipino markers.
 * Pure English phrases (including "programming lang benchmark") stay "en".
 */
export function detectLanguageBucket(text: string): LanguageBucket {
  const lower = text.toLowerCase();
  if (/\bpaki-[a-z]/i.test(lower)) return "tl-mixed";
  if (/\b(?:okay|ok|sige|ayos)\s+lang\b/i.test(lower)) return "tl-mixed";

  const tokens = lower.split(/[^a-z]+/i).filter(Boolean);
  if (tokens.length === 0) return "en";

  let generalCount = 0;
  for (const tok of tokens) {
    if (UNAMBIGUOUS_TAGALOG_MARKERS.has(tok)) return "tl-mixed";
    if (GENERAL_TAGALOG_MARKERS.has(tok)) {
      generalCount++;
      if (generalCount >= 2) return "tl-mixed";
    }
  }
  return "en";
}

export const INTENT_PROTOTYPES: Record<CoreIntentLabel, string> = {
  decision: "final decision chose option agreed approved napagdesisyunan pinili final choice trade-off",
  architecture: "system architecture design schema protocol module boundary database structure disenyo arkitektura",
  project: "project milestone roadmap deliverable sprint launch task timeline proyekto plano deadline",
  preference: "personal preference style rule always never prefer gusto mas gusto ugali standard",
  research: "research study paper benchmark findings analysis evidence comparison saliksik pag-aaral datos",
  procedure: "step by step guide checklist runbook setup instructions command how to hakbang proseso gabay",
  journal: "journal reflection today thought feeling diary daily log notes talaarawan araw-araw",
  reference: "reference documentation specification api table formula code lookup sanggunian detalye",
};

export const DOMAIN_PROTOTYPES: Record<CoreDomainLabel, string> = {
  "civil-engineering": "civil engineering drainage site grading concrete road asphalt excavation dpwh DPWH kalsada semento",
  "structural-engineering": "structural engineering beam column rebar footing seismic shear load nscp NSCP bakal poste biga",
  "business-ops": "business operations client proposal vendor supplier staffing workflow negosyo kliyente kontrata",
  "event-safety": "event safety crowd control barricade permit ingress egress fire exit emergency kaligtasan tao",
  "software-architecture": "software architecture typescript api database sqlite worker microservice cache mcp code",
  "finance-ops": "finance operations invoice budget cashflow tax vat billing payroll receipt presyo bayad gastos",
};

const INTENT_RULES: Record<CoreIntentLabel, string[]> = {
  decision: ["decided", "decision", "chose", "choose", "approved", "finalize", "napagdesisyunan", "pinili", "piliin", "final"],
  architecture: ["architecture", "schema", "protocol", "boundary", "database", "diagram", "arkitektura", "disenyo", "module", "pipeline"],
  project: ["project", "milestone", "roadmap", "deadline", "sprint", "deliverable", "proyekto", "schedule", "timeline", "launch"],
  preference: ["prefer", "preference", "always", "never", "default", "style", "gusto", "ayaw", "ugali", "rule"],
  research: ["research", "benchmark", "findings", "study", "paper", "comparison", "compare", "eval", "datos", "saliksik"],
  procedure: ["step", "steps", "runbook", "checklist", "install", "setup", "command", "deploy", "hakbang", "proseso", "paano"],
  journal: ["today", "felt", "reflection", "diary", "journal", "morning", "tonight", "araw", "ngayon", "talaarawan"],
  reference: ["reference", "spec", "specification", "formula", "table", "lookup", "cheatsheet", "manual", "sanggunian", "clause"],
};

const DOMAIN_RULES: Record<CoreDomainLabel, string[]> = {
  "civil-engineering": ["civil", "drainage", "grading", "concrete", "asphalt", "road", "excavation", "dpwh", "kalsada", "semento", "buhos"],
  "structural-engineering": ["structural", "beam", "column", "rebar", "footing", "seismic", "shear", "slab", "nscp", "biga", "poste", "bakal"],
  "business-ops": ["client", "vendor", "supplier", "proposal", "contract", "operations", "negosyo", "kliyente", "kontrata", "meeting"],
  "event-safety": ["safety", "crowd", "barricade", "ingress", "egress", "permit", "evacuation", "fire", "kaligtasan", "marshals"],
  "software-architecture": ["typescript", "sqlite", "onnx", "api", "worker", "mcp", "repo", "function", "daemon", "subprocess"],
  "finance-ops": ["invoice", "budget", "cashflow", "payroll", "tax", "vat", "billing", "receipt", "bayad", "gastos", "presyo", "sweldo"],
};

export interface CalibrationResult<T extends string> {
  label: T | "abstain";
  top1: number;
  top2: number;
  margin: number;
  abstained: boolean;
}

/**
 * Strict margin calibration gate:
 * Accepts top1 ONLY when top1 >= 0.65 AND (top1 - top2) >= 0.15; otherwise abstains.
 */
export function calibratePrediction<T extends string>(
  scores: Record<string, number>,
  minTop1 = CALIBRATION_MIN_TOP1,
  minMargin = CALIBRATION_MIN_MARGIN,
): CalibrationResult<T> {
  const entries = Object.entries(scores)
    .map(([label, score]) => [label, Number.isFinite(score) ? score : 0] as const)
    .sort((a, b) => b[1] - a[1]);

  if (entries.length === 0) {
    return { label: "abstain", top1: 0, top2: 0, margin: 0, abstained: true };
  }
  const [bestLabel, top1] = entries[0]!;
  const top2 = entries[1]?.[1] ?? 0;
  const margin = Number((top1 - top2).toFixed(4));
  const roundedTop1 = Number(top1.toFixed(4));
  const roundedTop2 = Number(top2.toFixed(4));

  if (top1 >= minTop1 && margin >= minMargin) {
    return {
      label: bestLabel as T,
      top1: roundedTop1,
      top2: roundedTop2,
      margin,
      abstained: false,
    };
  }
  return {
    label: "abstain",
    top1: roundedTop1,
    top2: roundedTop2,
    margin,
    abstained: true,
  };
}

function scoreByRules(text: string, rules: Record<string, string[]>): Record<string, number> {
  const tokens = new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9-]+/i)
      .filter(Boolean),
  );
  const scores: Record<string, number> = {};
  for (const [label, keywords] of Object.entries(rules)) {
    let hits = 0;
    for (const kw of keywords) {
      if (tokens.has(kw)) hits++;
    }
    if (hits === 0) {
      scores[label] = 0.05;
    } else if (hits === 1) {
      scores[label] = 0.52;
    } else if (hits === 2) {
      scores[label] = 0.72;
    } else {
      scores[label] = Math.min(0.95, 0.72 + (hits - 2) * 0.08);
    }
  }
  return scores;
}

export interface TagPrediction {
  language_bucket: LanguageBucket;
  intent: FolioIntent;
  domain: CoreDomainLabel | null;
  tags: string[];
  top1: number;
  top2: number;
  margin: number;
  abstained: boolean;
  provenance: "auto-onnx" | "auto-rules";
  model_id: string;
  routed_to_gliclass: boolean;
}

export interface TagBatchOptions {
  mode?: "hybrid" | "single" | "rules" | "cloud" | "off";
  enModel?: string;
  tlModel?: string;
  modelsDir?: string;
  mock?: boolean;
  allowOnnx?: boolean;
  enModelAvailable?: boolean;
  tlModelAvailable?: boolean;
  minTop1?: number;
  minMargin?: number;
  onModelError?: (modelId: string, err: unknown) => void;
}

/**
 * Maps Granite 97M raw cosine similarities against bilingual prototypes to calibrated
 * probabilities using a strict noise floor (`rawTop1 < 0.55 || rawMargin < 0.025`)
 * followed by temperature-scaled softmax (`T = 0.05`).
 */
export function calibrateGraniteCosines(
  rawScores: Record<string, number>,
  temperature = 0.04,
  minRawTop1 = 0.55,
  minRawMargin = 0.025,
): Record<string, number> {
  const entries = Object.entries(rawScores)
    .map(([label, score]) => [label, Number.isFinite(score) ? score : 0] as const)
    .sort((a, b) => b[1] - a[1]);
  const out: Record<string, number> = {};
  if (entries.length === 0) return out;
  const rawTop1 = entries[0]![1];
  const rawTop2 = entries[1]?.[1] ?? 0;
  if (rawTop1 < minRawTop1 || rawTop1 - rawTop2 < minRawMargin) {
    for (const [label] of entries) out[label] = 0;
    return out;
  }
  let denom = 0;
  const exps: Array<[string, number]> = [];
  for (const [label, score] of entries) {
    const e = Math.exp((score - rawTop1) / temperature);
    exps.push([label, e]);
    denom += e;
  }
  for (const [label, e] of exps) {
    out[label] = denom > 0 ? e / denom : 0;
  }
  return out;
}

function finalizePrediction(
  languageBucket: LanguageBucket,
  intentScores: Record<string, number>,
  domainScores: Record<string, number>,
  meta: {
    provenance: "auto-onnx" | "auto-rules";
    modelId: string;
    routedToGliclass: boolean;
    minTop1: number;
    minMargin: number;
  },
): TagPrediction {
  const intentCal = calibratePrediction<CoreIntentLabel>(intentScores, meta.minTop1, meta.minMargin);
  const domainCal = calibratePrediction<CoreDomainLabel>(domainScores, meta.minTop1, meta.minMargin);
  const domain = domainCal.abstained ? null : (domainCal.label as CoreDomainLabel);

  const tags: string[] = [`lang:${languageBucket}`];
  if (!intentCal.abstained) tags.push(`intent:${intentCal.label}`);
  if (domain) tags.push(`domain:${domain}`);

  return {
    language_bucket: languageBucket,
    intent: intentCal.abstained ? "abstain" : (intentCal.label as FolioIntent),
    domain,
    tags,
    top1: intentCal.top1,
    top2: intentCal.top2,
    margin: intentCal.margin,
    abstained: intentCal.abstained,
    provenance: meta.provenance,
    model_id: meta.modelId,
    routed_to_gliclass: meta.routedToGliclass,
  };
}

/**
 * Classifies a batch of texts using Option A routing:
 * - "en" -> gliclass-edge-v3.0 (when available & enabled) -> calibrated rules fallback
 * - "tl-mixed" -> NEVER calls gliclass-edge-v3.0! Routes strictly to Granite 97M zero-shot
 *   label-prototype cosine (when available & enabled) -> calibrated bilingual rules fallback.
 */
export async function tagBatch(texts: string[], opts: TagBatchOptions = {}): Promise<TagPrediction[]> {
  if (texts.length === 0) return [];
  const mode = opts.mode ?? "hybrid";
  const enModel = opts.enModel ?? GLICLASS_MODEL_ID;
  const tlModel = opts.tlModel ?? GRANITE_MODEL_ID;
  const minTop1 = opts.minTop1 ?? CALIBRATION_MIN_TOP1;
  const minMargin = opts.minMargin ?? CALIBRATION_MIN_MARGIN;
  const allowOnnx = opts.allowOnnx !== false && mode !== "rules" && mode !== "off" && mode !== "cloud";

  const results: Array<TagPrediction | undefined> = new Array(texts.length);
  const enIndices: number[] = [];
  const tlIndices: number[] = [];

  for (let i = 0; i < texts.length; i++) {
    const bucket = detectLanguageBucket(texts[i]!);
    if (bucket === "tl-mixed") tlIndices.push(i);
    else enIndices.push(i);
  }

  // English bucket: GLiClass v3 (only when enabled & artifacts present, or mock)
  if (enIndices.length > 0) {
    const canUseEnOnnx =
      allowOnnx &&
      (opts.mock || (opts.enModelAvailable ?? hasModelArtifacts(enModel, opts.modelsDir)));
    let enDone = false;
    if (canUseEnOnnx) {
      try {
        const enTexts = enIndices.map((idx) => texts[idx]!);
        const intentRes = await classifyBatchViaSubprocess(enModel, enTexts, [...INTENT_LABELS], {
          modelsDir: opts.modelsDir,
          mock: opts.mock,
        });
        const domainRes = await classifyBatchViaSubprocess(enModel, enTexts, [...DOMAIN_LABELS], {
          modelsDir: opts.modelsDir,
          mock: opts.mock,
        });
        for (let k = 0; k < enIndices.length; k++) {
          results[enIndices[k]!] = finalizePrediction(
            "en",
            intentRes.scores[k] ?? {},
            domainRes.scores[k] ?? {},
            {
              provenance: intentRes.provider === "onnx-cpu" ? "auto-onnx" : "auto-rules",
              modelId: enModel,
              routedToGliclass: !opts.mock && intentRes.provider === "onnx-cpu",
              minTop1,
              minMargin,
            },
          );
        }
        enDone = true;
      } catch (err) {
        opts.onModelError?.(enModel, err);
      }
    }
    if (!enDone) {
      for (const idx of enIndices) {
        const text = texts[idx]!;
        results[idx] = finalizePrediction(
          "en",
          scoreByRules(text, INTENT_RULES),
          scoreByRules(text, DOMAIN_RULES),
          {
            provenance: "auto-rules",
            modelId: "rules-en-v1",
            routedToGliclass: false,
            minTop1,
            minMargin,
          },
        );
      }
    }
  }

  // Taglish / Filipino bucket: STRICTLY NEVER routes to gliclass-edge-v3.0!
  // Uses Granite 97M zero-shot bilingual label-prototype cosine, or calibrated bilingual rules fallback.
  if (tlIndices.length > 0) {
    const canUseTlOnnx =
      allowOnnx &&
      (opts.mock || (opts.tlModelAvailable ?? hasModelArtifacts(tlModel, opts.modelsDir)));
    let tlDone = false;
    if (canUseTlOnnx) {
      try {
        const tlTexts = tlIndices.map((idx) => texts[idx]!);
        const protoKeys = [
          ...INTENT_LABELS.map((l) => ({ kind: "intent" as const, label: l, text: INTENT_PROTOTYPES[l] })),
          ...DOMAIN_LABELS.map((l) => ({ kind: "domain" as const, label: l, text: DOMAIN_PROTOTYPES[l] })),
        ];
        const allItems = [...protoKeys.map((p) => p.text), ...tlTexts];
        const embRes = await embedBatchViaSubprocess(tlModel, allItems, {
          modelsDir: opts.modelsDir,
          mock: opts.mock,
        });
        const protoVecs = embRes.vectors.slice(0, protoKeys.length);
        const textVecs = embRes.vectors.slice(protoKeys.length);

        for (let k = 0; k < tlIndices.length; k++) {
          const tv = textVecs[k]!;
          const rawIntentScores: Record<string, number> = {};
          const rawDomainScores: Record<string, number> = {};
          for (let p = 0; p < protoKeys.length; p++) {
            const pv = protoVecs[p]!;
            const sim = Math.max(0, cosineInt8(tv.quant, tv.scale, pv.quant, pv.scale));
            const entry = protoKeys[p]!;
            if (entry.kind === "intent") rawIntentScores[entry.label] = sim;
            else rawDomainScores[entry.label] = sim;
          }
          const text = tlTexts[k]!;
          const wordCount = text.trim().split(/\s+/).filter(Boolean).length;
          // Short acks/utterances (<4 words, e.g. "Okay lang", "ayos na ito") lack topical signal and must abstain.
          const intentScores = wordCount >= 4 ? calibrateGraniteCosines(rawIntentScores) : {};
          const domainScores = wordCount >= 4 ? calibrateGraniteCosines(rawDomainScores) : {};
          let pred = finalizePrediction("tl-mixed", intentScores, domainScores, {
            provenance: embRes.provider === "onnx-cpu" ? "auto-onnx" : "auto-rules",
            modelId: tlModel,
            routedToGliclass: false,
            minTop1,
            minMargin,
          });
          // In hybrid mode, if Granite zero-shot abstains on BOTH intent and domain (cosine tie),
          // run the calibrated bilingual rules fallback under the exact same margin gate.
          if (mode === "hybrid" && pred.intent === "abstain" && pred.domain === null) {
            const rulesPred = finalizePrediction(
              "tl-mixed",
              scoreByRules(text, INTENT_RULES),
              scoreByRules(text, DOMAIN_RULES),
              {
                provenance: "auto-rules",
                modelId: "rules-tl-bilingual-v1",
                routedToGliclass: false,
                minTop1,
                minMargin,
              },
            );
            if (!rulesPred.abstained || rulesPred.domain !== null) {
              pred = rulesPred;
            }
          }
          results[tlIndices[k]!] = pred;
        }
        tlDone = true;
      } catch (err) {
        opts.onModelError?.(tlModel, err);
      }
    }
    if (!tlDone) {
      for (const idx of tlIndices) {
        const text = texts[idx]!;
        results[idx] = finalizePrediction(
          "tl-mixed",
          scoreByRules(text, INTENT_RULES),
          scoreByRules(text, DOMAIN_RULES),
          {
            provenance: "auto-rules",
            modelId: "rules-tl-bilingual-v1",
            routedToGliclass: false,
            minTop1,
            minMargin,
          },
        );
      }
    }
  }

  return results as TagPrediction[];
}

export async function tagText(text: string, opts: TagBatchOptions = {}): Promise<TagPrediction> {
  const [res] = await tagBatch([text], opts);
  return res!;
}

/** Helper to calibrate arbitrary precomputed float scores (e.g. unit testing prototype vectors). */
export function scoreAgainstPrototypes(
  queryVec: Float32Array,
  prototypes: Record<string, Float32Array>,
): Record<string, number> {
  const q = quantizeInt8(queryVec);
  const scores: Record<string, number> = {};
  for (const [label, vec] of Object.entries(prototypes)) {
    const p = quantizeInt8(vec);
    scores[label] = Math.max(0, cosineInt8(q.quant, q.scale, p.quant, p.scale));
  }
  return scores;
}
