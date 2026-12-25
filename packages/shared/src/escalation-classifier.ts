// Locally trained escalation classifier (row 1717; specs/escalation-classifier.md): numeric features
// of a routing decision, the user's labels, a pre-registered evaluation rule, a logistic-regression
// classifier trained on the training split only, a one-shot shadow evaluation against the current
// router on the held-out split, and the promotion gate. Pure: no I/O, no clock, no randomness.
//
// The trainer and predictor are a TypeScript port of racecontrol `bench/escalation_eval/
// train_classifier.py` (https://github.com/PhilipJohnBasile/racecontrol), MIT License,
// Copyright (c) 2026 Philip John Basile (record in third-party/copied-components.json). The features,
// labels, registration, split, shadow evaluation and promotion gate are Orvlet's.
import { z } from "zod";
import { PREDICTIVE_COMPLEXITIES, PREDICTIVE_TASK_CLASSES, type PredictiveRequestFeatures } from "./predictive-routing.js";

export const ESCALATION_FEATURES_VERSION = 1;

const HARD_TERMS =
  /\b(why|race|deadlock|livelock|intermittent|only (?:on|under|when)|reproduc\w*|prove|derive|concurren\w*|corrupt\w*|leak\w*|regress\w*|bimodal|nondetermin\w*|sound(?:ness)?|invariant|memory order\w*|atomic\w*|interleav\w*|root cause|under load)\b/giu;
const EASY_TERMS = /\b(rename|typo|format|bump|docstring|summary|summari[sz]e|convert|add a getter|one-line|readme|changelog|hi|hello|thanks|morning)\b/giu;

/** Feature names, in vector order. Ids and numbers only: no prompt text is ever stored. */
export const ESCALATION_FEATURE_NAMES: readonly string[] = [
  "complexity",
  "log1p_input_tokens",
  "attachments",
  "code_fence",
  "question_marks",
  "hard_terms",
  "easy_terms",
  ...PREDICTIVE_TASK_CLASSES.map((taskClass) => `class_${taskClass}`),
];

function count(pattern: RegExp, text: string): number {
  return [...text.matchAll(pattern)].length;
}

/** The decision's feature vector, computed from the prompt at decision time (the prompt is not kept). */
export function escalationFeatureVector(prompt: string, features: PredictiveRequestFeatures, attachments = 0): number[] {
  return [
    PREDICTIVE_COMPLEXITIES.indexOf(features.complexity),
    Math.log1p(Math.max(0, features.estimatedInputTokens)),
    Math.max(0, attachments),
    /```/u.test(prompt) ? 1 : 0,
    Math.min(10, count(/\?/gu, prompt)),
    Math.min(10, count(HARD_TERMS, prompt)),
    Math.min(10, count(EASY_TERMS, prompt)),
    ...PREDICTIVE_TASK_CLASSES.map((taskClass) => (features.taskClass === taskClass ? 1 : 0)),
  ];
}

const modelRefSchema = z.object({ providerId: z.string().min(1).max(200), modelId: z.string().min(1).max(400) }).strict();

/** One logged routing decision (local file, ids and numbers only). */
export const routingDecisionRecordSchema = z
  .object({
    version: z.literal(1),
    /** The task's session id: one decision per task. */
    id: z.string().min(1).max(200),
    at: z.number().int().nonnegative(),
    featuresVersion: z.literal(ESCALATION_FEATURES_VERSION),
    features: z.array(z.number().finite()).length(ESCALATION_FEATURE_NAMES.length),
    taskModel: modelRefSchema,
    routerModel: modelRefSchema,
    /** The current router escalated: it picked a model other than the task's own. */
    routerEscalated: z.boolean(),
    manualOverride: z.boolean(),
    /** The classifier's prediction, recorded only (shadow), when a trained classifier exists. */
    shadow: z.object({ artifactHash: z.string().regex(/^[0-9a-f]{64}$/u), probability: z.number().min(0).max(1), escalate: z.boolean() }).strict().optional(),
    /** What the promoted classifier changed, when it was promoted. */
    applied: z.object({ artifactHash: z.string().regex(/^[0-9a-f]{64}$/u), model: modelRefSchema, changed: z.boolean() }).strict().optional(),
  })
  .strict();
export type RoutingDecisionRecord = z.infer<typeof routingDecisionRecordSchema>;

/** The user's label for one decision: whether it needed the escalated (stronger) model. */
export const routingLabelSchema = z
  .object({
    decisionId: z.string().min(1).max(200),
    needsEscalation: z.boolean(),
    at: z.number().int().nonnegative(),
    note: z.string().max(300).optional(),
  })
  .strict();
export type RoutingLabel = z.infer<typeof routingLabelSchema>;

/** The pre-registered evaluation rule. Frozen by its hash before any classifier is trained. */
export const escalationRegistrationSchema = z
  .object({
    version: z.literal(1),
    registeredAt: z.number().int().nonnegative(),
    metric: z.literal("weighted-error-cost"),
    /** Cost of escalating a decision that did not need it. */
    falsePositiveWeight: z.number().min(0).max(1_000),
    /** Cost of not escalating a decision that needed it. */
    falseNegativeWeight: z.number().min(0).max(1_000),
    /** Share of labeled decisions held out (by a hash of the decision id and the seed). */
    holdoutFraction: z.number().min(0.1).max(0.5),
    seed: z.number().int().min(0).max(2 ** 31 - 1),
    threshold: z.number().gt(0).lt(1),
    minTrainExamples: z.number().int().min(20).max(100_000),
    minHoldoutExamples: z.number().int().min(10).max(100_000),
    /** "Lower cost wins"; the classifier must be strictly lower than the current router. */
    decision: z.literal("promote only if the classifier's held-out weighted error cost is strictly lower than the current router's"),
  })
  .strict();
export type EscalationRegistration = z.infer<typeof escalationRegistrationSchema>;

export const escalationArtifactSchema = z
  .object({
    version: z.literal(1),
    registrationHash: z.string().regex(/^[0-9a-f]{64}$/u),
    featuresVersion: z.literal(ESCALATION_FEATURES_VERSION),
    featureNames: z.array(z.string()),
    weights: z.array(z.number().finite()),
    bias: z.number().finite(),
    means: z.array(z.number().finite()),
    stds: z.array(z.number().finite().positive()),
    trainedAt: z.number().int().nonnegative(),
    trainedOn: z.object({ examples: z.number().int(), positives: z.number().int(), decisionIds: z.array(z.string()) }).strict(),
  })
  .strict();
export type EscalationArtifact = z.infer<typeof escalationArtifactSchema>;

export interface Confusion {
  tp: number;
  fp: number;
  fn: number;
  tn: number;
  cost: number;
}

export const escalationEvaluationSchema = z
  .object({
    version: z.literal(1),
    registrationHash: z.string().regex(/^[0-9a-f]{64}$/u),
    artifactHash: z.string().regex(/^[0-9a-f]{64}$/u),
    evaluatedAt: z.number().int().nonnegative(),
    arm: z.literal("shadow"),
    holdoutExamples: z.number().int(),
    holdoutIds: z.array(z.string()),
    classifier: z.object({ tp: z.number().int(), fp: z.number().int(), fn: z.number().int(), tn: z.number().int(), cost: z.number() }).strict(),
    router: z.object({ tp: z.number().int(), fp: z.number().int(), fn: z.number().int(), tn: z.number().int(), cost: z.number() }).strict(),
    beatsRouter: z.boolean(),
    reason: z.string(),
  })
  .strict();
export type EscalationEvaluation = z.infer<typeof escalationEvaluationSchema>;

/** Deterministic split: FNV-1a of seed and id mapped to [0, 1). */
export function escalationSplit(decisionId: string, registration: Pick<EscalationRegistration, "seed" | "holdoutFraction">): "train" | "holdout" {
  let hash = 0x811c9dc5;
  for (const char of `${registration.seed}\u0000${decisionId}`) {
    hash ^= char.codePointAt(0)!;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash / 2 ** 32 < registration.holdoutFraction ? "holdout" : "train";
}

export interface LabeledDecision {
  decision: RoutingDecisionRecord;
  label: RoutingLabel;
}

/** Joins decisions with their latest label; unlabeled decisions are left out. */
export function labeledDecisions(decisions: readonly RoutingDecisionRecord[], labels: readonly RoutingLabel[]): LabeledDecision[] {
  const latest = new Map<string, RoutingLabel>();
  for (const label of labels) {
    const previous = latest.get(label.decisionId);
    if (!previous || label.at >= previous.at) latest.set(label.decisionId, label);
  }
  const byId = new Map<string, RoutingDecisionRecord>();
  for (const decision of decisions) byId.set(decision.id, decision);
  return [...byId.values()].flatMap((decision) => {
    const label = latest.get(decision.id);
    return label ? [{ decision, label }] : [];
  });
}

export class EscalationClassifierError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EscalationClassifierError";
  }
}

/**
 * Weighted logistic regression by plain gradient descent over standardized features (port of
 * racecontrol's `train`). Deterministic: zero initial weights, fixed epochs.
 */
export function trainEscalationClassifier(
  examples: ReadonlyArray<{ vector: readonly number[]; label: boolean }>,
  options: { epochs?: number; learningRate?: number; l2?: number } = {},
): Pick<EscalationArtifact, "weights" | "bias" | "means" | "stds"> {
  const epochs = options.epochs ?? 800;
  const learningRate = options.learningRate ?? 0.05;
  const l2 = options.l2 ?? 1e-3;
  const dimension = ESCALATION_FEATURE_NAMES.length;
  const means = Array.from({ length: dimension }, (_, index) => examples.reduce((sum, example) => sum + example.vector[index]!, 0) / examples.length);
  const stds = Array.from({ length: dimension }, (_, index) => {
    const variance = examples.reduce((sum, example) => sum + (example.vector[index]! - means[index]!) ** 2, 0) / examples.length;
    return Math.sqrt(variance) || 1;
  });
  const scaled = examples.map((example) => ({ x: example.vector.map((value, index) => (value - means[index]!) / stds[index]!), y: example.label ? 1 : 0 }));
  const weights = Array.from({ length: dimension }, () => 0);
  let bias = 0;
  for (let epoch = 0; epoch < epochs; epoch += 1) {
    const gradient = Array.from({ length: dimension }, () => 0);
    let gradientBias = 0;
    for (const { x, y } of scaled) {
      const z = bias + x.reduce((sum, value, index) => sum + weights[index]! * value, 0);
      const p = 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));
      const error = p - y;
      for (let index = 0; index < dimension; index += 1) gradient[index]! += error * x[index]!;
      gradientBias += error;
    }
    for (let index = 0; index < dimension; index += 1) weights[index] = weights[index]! - learningRate * (gradient[index]! / scaled.length + l2 * weights[index]!);
    bias -= (learningRate * gradientBias) / scaled.length;
  }
  return { weights, bias, means, stds };
}

export function predictEscalation(model: Pick<EscalationArtifact, "weights" | "bias" | "means" | "stds">, vector: readonly number[]): number {
  const z = model.bias + vector.reduce((sum, value, index) => sum + model.weights[index]! * ((value - model.means[index]!) / model.stds[index]!), 0);
  return 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));
}

/** The training examples of a registration: labeled decisions in the training split only. */
export function trainingSet(registration: EscalationRegistration, labeled: readonly LabeledDecision[]): LabeledDecision[] {
  return labeled.filter((item) => escalationSplit(item.decision.id, registration) === "train");
}

export function holdoutSet(registration: EscalationRegistration, labeled: readonly LabeledDecision[]): LabeledDecision[] {
  return labeled.filter((item) => escalationSplit(item.decision.id, registration) === "holdout");
}

function confusion(pairs: ReadonlyArray<{ predicted: boolean; actual: boolean }>, registration: EscalationRegistration): Confusion {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  for (const { predicted, actual } of pairs) {
    if (predicted && actual) tp += 1;
    else if (predicted) fp += 1;
    else if (actual) fn += 1;
    else tn += 1;
  }
  return { tp, fp, fn, tn, cost: fp * registration.falsePositiveWeight + fn * registration.falseNegativeWeight };
}

/**
 * The shadow-arm evaluation: on held-out labeled decisions only, what the classifier would have
 * decided against what the current router did, both scored with the registered metric. Nothing
 * routes here.
 */
export function evaluateEscalationShadow(input: {
  registration: EscalationRegistration;
  registrationHash: string;
  artifact: EscalationArtifact;
  artifactHash: string;
  labeled: readonly LabeledDecision[];
  at: number;
}): EscalationEvaluation {
  const { registration, artifact } = input;
  if (artifact.registrationHash !== input.registrationHash) {
    throw new EscalationClassifierError("The classifier was trained under a different registration; train it again under the current one.");
  }
  const holdout = holdoutSet(registration, input.labeled);
  const trained = new Set(artifact.trainedOn.decisionIds);
  if (holdout.some((item) => trained.has(item.decision.id))) {
    throw new EscalationClassifierError("A held-out decision was used for training; this evaluation would not be valid.");
  }
  const classifier = confusion(
    holdout.map((item) => ({ predicted: predictEscalation(artifact, item.decision.features) >= registration.threshold, actual: item.label.needsEscalation })),
    registration,
  );
  const router = confusion(holdout.map((item) => ({ predicted: item.decision.routerEscalated, actual: item.label.needsEscalation })), registration);
  const enough = holdout.length >= registration.minHoldoutExamples;
  const beatsRouter = enough && classifier.cost < router.cost;
  const reason = !enough
    ? `Only ${holdout.length} held-out labeled decisions; the registration needs ${registration.minHoldoutExamples}.`
    : beatsRouter
      ? `The classifier's held-out cost ${classifier.cost} is lower than the current router's ${router.cost}.`
      : `The classifier's held-out cost ${classifier.cost} is not lower than the current router's ${router.cost}.`;
  return {
    version: 1,
    registrationHash: input.registrationHash,
    artifactHash: input.artifactHash,
    evaluatedAt: input.at,
    arm: "shadow",
    holdoutExamples: holdout.length,
    holdoutIds: holdout.map((item) => item.decision.id),
    classifier,
    router,
    beatsRouter,
    reason,
  };
}

/** The promotion gate: only an evaluation of this artifact under this registration that beat the router. */
export function escalationPromotionRefusal(input: {
  registrationHash: string | undefined;
  artifactHash: string | undefined;
  evaluation: EscalationEvaluation | undefined;
}): string | null {
  if (!input.registrationHash) return "There is no registration. Register the evaluation rule first.";
  if (!input.artifactHash) return "There is no trained classifier.";
  const evaluation = input.evaluation;
  if (!evaluation) return "The classifier has not been evaluated. Run the shadow evaluation first.";
  if (evaluation.registrationHash !== input.registrationHash || evaluation.artifactHash !== input.artifactHash) {
    return "The evaluation is for another registration or classifier.";
  }
  if (!evaluation.beatsRouter) return `Promotion refused: ${evaluation.reason}`;
  return null;
}

/** What the session runtime gets (row 1717): the classifier, if any, and the decision log. */
export interface EscalationRuntimeClassifier {
  artifact: EscalationArtifact;
  artifactHash: string;
  /** Promoted through the gate; otherwise the classifier only records what it would do (shadow). */
  promoted: boolean;
  threshold: number;
}

export interface EscalationRuntimePort {
  load(): Promise<EscalationRuntimeClassifier | undefined>;
  record(record: RoutingDecisionRecord): Promise<void>;
}
