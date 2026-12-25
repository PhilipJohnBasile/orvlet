import { z } from "zod";
import { trainingHyperparametersSchema } from "./hyperparameters.js";
import type { TrainingPlan } from "./studioPlanRow2808.js";

/**
 * Elicit-versus-train pre-flight (row 2807, specs/model-studio-preflight-row2807.md). Before a training job the same
 * held-out prompts are scored with the base model, with a canon in front, and with a verify-and-repair loop; the
 * proposed fine-tune is shown as a planned cost beside them (it is not run), and the recommendation says plainly when
 * training is unlikely to help. Pure: request schema and the recommendation rule.
 */
export const PREFLIGHT_MAX_ROWS = 60;
export const PREFLIGHT_DEFAULT_TARGET = 0.9;

export const preflightRequestSchema = z.strictObject({
  op: z.literal("preflight"),
  model: z.string().min(1).max(2048),
  /** Held-out rows with `prompt` and `completion`. */
  evaluationSetPath: z.string().min(1).max(4096).startsWith("/"),
  /** Instructions placed before every prompt in the canon arms. */
  canon: z.string().max(4000).default(""),
  /** The first N rows of this training file become worked examples in the canon arms. */
  fewShotFromPath: z.string().min(1).max(4096).startsWith("/").optional(),
  fewShotCount: z.number().int().min(0).max(8).default(3),
  /** A regular expression the first line of an answer must match; enables the verify-and-repair arm. */
  verifierPattern: z.string().min(1).max(300).optional(),
  target: z.number().min(0.05).max(1).default(PREFLIGHT_DEFAULT_TARGET),
  /** The fine-tune being considered; its planned cost is shown. */
  hyperparameters: trainingHyperparametersSchema,
});
export type PreflightRequest = z.infer<typeof preflightRequestSchema>;

export const preflightDecisionRequestSchema = z.strictObject({ op: z.literal("recordPreflightDecision"), id: z.string().uuid(), decision: z.enum(["train", "dont-train"]) });
export const preflightRequestSchemas = [preflightRequestSchema, preflightDecisionRequestSchema, z.strictObject({ op: z.literal("listPreflights") })] as const;

export const preflightArmSchema = z.object({
  id: z.enum(["base", "canon", "verify-repair"]),
  correct: z.number().int(),
  total: z.number().int(),
  score: z.number(),
  seconds: z.number(),
  generatedTokensApprox: z.number().int(),
  repairs: z.number().int(),
  stillRejected: z.number().int(),
  samples: z.array(z.object({ prompt: z.string().max(300), expected: z.string().max(300), answer: z.string().max(300), correct: z.boolean() })).max(3),
});
export type PreflightArm = z.infer<typeof preflightArmSchema>;

export type PreflightAdvice = "enough-without-training" | "refine-elicitation" | "training-likely-needed";

export interface PreflightVerdict {
  readonly advice: PreflightAdvice;
  readonly bestArm: PreflightArm["id"];
  readonly bestScore: number;
  readonly baseScore: number;
  readonly sentence: string;
}

const pct = (value: number) => `${Math.round(value * 100)}%`;
const duration = (seconds: number) => (seconds < 90 ? `${Math.max(1, Math.round(seconds))} s` : `${(seconds / 60).toFixed(1)} min`);

/** The rule: stop when a non-training arm reaches the target; refine when elicitation helps; otherwise train. */
export function adviseFromArms(arms: readonly PreflightArm[], target: number, plan?: Pick<TrainingPlan, "predictedTotalSeconds" | "predictedPeakBytes">): PreflightVerdict {
  const base = arms.find((arm) => arm.id === "base")?.score ?? 0;
  const best = arms.reduce((winner, arm) => (arm.score > winner.score ? arm : winner), arms[0]!);
  const cost = plan ? ` Training would take about ${duration(plan.predictedTotalSeconds)} and ${(plan.predictedPeakBytes / 1024 ** 3).toFixed(1)} GiB of memory.` : "";
  if (best.score >= target) {
    return { advice: "enough-without-training", bestArm: best.id, bestScore: best.score, baseScore: base, sentence: `Training is not needed: ${best.id} already scores ${pct(best.score)} (base ${pct(base)}) against your ${pct(target)} target.${cost}` };
  }
  if (best.score - base >= 0.1) {
    return { advice: "refine-elicitation", bestArm: best.id, bestScore: best.score, baseScore: base, sentence: `Prompting helps (${best.id} ${pct(best.score)} against base ${pct(base)}) but is below your ${pct(target)} target: improve the canon or the verifier before spending a training run.${cost}` };
  }
  return { advice: "training-likely-needed", bestArm: best.id, bestScore: best.score, baseScore: base, sentence: `Prompting barely moves the score (best ${best.id} ${pct(best.score)}, base ${pct(base)}, target ${pct(target)}), so fine-tuning is the likelier way up.${cost}` };
}

export const preflightRecordSchema = z.object({
  id: z.string().uuid(),
  at: z.number(),
  model: z.string().max(2048),
  evaluationSetSHA256: z.string().regex(/^[0-9a-f]{64}$/u),
  rows: z.number().int(),
  target: z.number(),
  arms: z.array(preflightArmSchema).min(2).max(3),
  skipped: z.array(z.string().max(300)).max(4),
  advice: z.enum(["enough-without-training", "refine-elicitation", "training-likely-needed"]),
  sentence: z.string().max(800),
  plan: z.object({ predictedPeakBytes: z.number(), predictedStepSeconds: z.number(), predictedTotalSeconds: z.number(), throughputBasis: z.string() }),
  decision: z.enum(["train", "dont-train"]).optional(),
});
export type PreflightRecord = z.infer<typeof preflightRecordSchema>;
