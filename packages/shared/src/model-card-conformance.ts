// Model-card conformance (specs/engine-model-tuning.md, "Model-card conformance check"): compares the
// effective sampling values and chat template of a loaded model with the defaults in its local model
// folder. Pure; the folder is read by the desktop main process and nothing is written back.
import { z } from "zod";

export const orvletEngineModelCardSchema = z
  .object({
    temperature: z.number().min(0).max(2).optional(),
    topP: z.number().min(0).max(1).optional(),
    topK: z.number().int().min(0).max(100_000).optional(),
    /** `model_type` of config.json, lower case. */
    modelType: z.string().max(100).optional(),
    chatTemplate: z.string().max(1_048_576).optional(),
  })
  .strict();
export type OrvletEngineModelCard = z.infer<typeof orvletEngineModelCardSchema>;

/** Reads the card fields out of parsed folder files. Values that are missing or out of range are dropped. */
export function modelCardFromFiles(files: {
  generationConfig?: unknown;
  config?: unknown;
  tokenizerConfig?: unknown;
  chatTemplateFile?: string;
}): OrvletEngineModelCard {
  const generation = record(files.generationConfig);
  const card: Record<string, unknown> = {};
  const temperature = number(generation.temperature);
  if (temperature !== undefined && temperature >= 0 && temperature <= 2) card.temperature = temperature;
  const topP = number(generation.top_p);
  if (topP !== undefined && topP >= 0 && topP <= 1) card.topP = topP;
  const topK = number(generation.top_k);
  if (topK !== undefined && Number.isInteger(topK) && topK >= 0 && topK <= 100_000) card.topK = topK;
  const modelType = record(files.config).model_type;
  if (typeof modelType === "string" && modelType) card.modelType = modelType.toLowerCase().slice(0, 100);
  const inline = record(files.tokenizerConfig).chat_template;
  const template = files.chatTemplateFile ?? (typeof inline === "string" ? inline : undefined);
  if (template && template.length <= 1_048_576) card.chatTemplate = template;
  return orvletEngineModelCardSchema.parse(card);
}

export interface EffectiveSampling {
  temperature?: number | null;
  topP?: number | null;
  topK?: number | null;
}

export interface ModelCardFinding {
  id: "thinking-low-temperature" | "temperature" | "top-p" | "top-k" | "chat-template";
  severity: "warning" | "info";
  message: string;
}

export interface ModelCardConformance {
  findings: ModelCardFinding[];
  /** The card values to apply in one click; absent when the sampling already matches or the card has none. */
  applicable?: { temperature?: number; topP?: number; topK?: number };
}

const THINKING_FAMILY = /(qwen3|qwq|qwen-3|deepseek-r1|thinking)/i;
const MIN_THINKING_TEMPERATURE = 0.5;

export function isThinkingFamily(modelName: string, card: OrvletEngineModelCard): boolean {
  return THINKING_FAMILY.test(modelName) || (card.modelType !== undefined && card.modelType.startsWith("qwen3"));
}

function same(a: number | null | undefined, b: number | undefined): boolean {
  return a === undefined || a === null || b === undefined || Math.abs(a - b) < 1e-9;
}

function normalizeTemplate(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/**
 * Warns only about mismatches known to hurt: a thinking model sampled with a low temperature (greedy-like
 * decoding makes reasoning loop) and a top-k or top-p that the card sets and the effective value drops.
 * Other differences are plain information, never warnings.
 */
export function checkModelCardConformance(input: {
  modelName: string;
  effective: EffectiveSampling;
  card: OrvletEngineModelCard;
  /** The template the engine uses (user override first), when known. */
  effectiveChatTemplate?: string;
}): ModelCardConformance {
  const { card, effective } = input;
  const findings: ModelCardFinding[] = [];
  const thinking = isThinkingFamily(input.modelName, card);
  const temperature = effective.temperature ?? undefined;
  const temperatureDiffers = !same(temperature, card.temperature);
  if (thinking && temperature !== undefined && temperature < MIN_THINKING_TEMPERATURE && temperatureDiffers) {
    findings.push({
      id: "thinking-low-temperature",
      severity: "warning",
      message: `Temperature ${temperature} is low for a thinking model; the model card uses ${card.temperature}. Low temperatures can make the reasoning repeat in a loop.`,
    });
  } else if (temperatureDiffers) {
    findings.push({
      id: "temperature",
      severity: "info",
      message: `Temperature is ${temperature}; the model card uses ${card.temperature}.`,
    });
  }
  if (!same(effective.topP, card.topP)) {
    findings.push({
      id: "top-p",
      severity: "info",
      message: `Top-p is ${effective.topP}; the model card uses ${card.topP}.`,
    });
  }
  if (!same(effective.topK, card.topK)) {
    const dropped = effective.topK === 0 && (card.topK ?? 0) > 0;
    findings.push({
      id: "top-k",
      severity: thinking && dropped ? "warning" : "info",
      message: `Top-k is ${effective.topK}; the model card uses ${card.topK}.`,
    });
  }
  if (
    card.chatTemplate !== undefined &&
    input.effectiveChatTemplate !== undefined &&
    normalizeTemplate(card.chatTemplate) !== normalizeTemplate(input.effectiveChatTemplate)
  ) {
    findings.push({
      id: "chat-template",
      severity: "info",
      message: "The chat template in use differs from the one in the model folder. Reset it in the template editor to use the card's.",
    });
  }
  const applicable: NonNullable<ModelCardConformance["applicable"]> = {};
  if (card.temperature !== undefined && !same(effective.temperature, card.temperature)) applicable.temperature = card.temperature;
  if (card.topP !== undefined && !same(effective.topP, card.topP)) applicable.topP = card.topP;
  if (card.topK !== undefined && !same(effective.topK, card.topK)) applicable.topK = card.topK;
  return { findings, ...(Object.keys(applicable).length > 0 ? { applicable } : {}) };
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
