import { z } from "zod";

export const MAX_RUBRIC_CRITERIA = 8;

export const rubricCriterionSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]{1,32}$/u),
  label: z.string().min(1).max(80),
  weight: z.number().int().min(1).max(5),
});
export type RubricCriterion = z.infer<typeof rubricCriterionSchema>;

export const rubricSchema = z
  .array(rubricCriterionSchema)
  .min(1)
  .max(MAX_RUBRIC_CRITERIA)
  .refine((criteria) => new Set(criteria.map((criterion) => criterion.id)).size === criteria.length, "Rubric criterion ids must be unique.");
export type Rubric = z.infer<typeof rubricSchema>;

export const DEFAULT_COMPARE_RUBRIC: Rubric = [
  { id: "correctness", label: "Correctness", weight: 5 },
  { id: "completeness", label: "Completeness", weight: 3 },
  { id: "minimal-diff", label: "Minimal, focused diff", weight: 2 },
  { id: "clarity", label: "Clarity", weight: 1 },
];

/** The rubrics the review surface offers; the user picks one before judging. */
export const COMPARE_RUBRIC_PRESETS = [
  { id: "balanced", label: "Balanced", rubric: DEFAULT_COMPARE_RUBRIC },
  {
    id: "correctness",
    label: "Correctness first",
    rubric: [
      { id: "correctness", label: "Correctness", weight: 5 },
      { id: "tests", label: "Tests and checks pass", weight: 4 },
      { id: "minimal-diff", label: "Minimal, focused diff", weight: 2 },
    ],
  },
  {
    id: "polish",
    label: "Readable change",
    rubric: [
      { id: "correctness", label: "Correctness", weight: 4 },
      { id: "clarity", label: "Readable code and naming", weight: 3 },
      { id: "comments", label: "Comments and docs updated", weight: 2 },
    ],
  },
] as const satisfies ReadonlyArray<{ id: string; label: string; rubric: Rubric }>;
export type CompareRubricPresetId = (typeof COMPARE_RUBRIC_PRESETS)[number]["id"];
export const COMPARE_RUBRIC_DEFAULT_ID: CompareRubricPresetId = "balanced";

export function compareRubricPreset(id: string | undefined): { id: CompareRubricPresetId; label: string; rubric: Rubric } {
  return COMPARE_RUBRIC_PRESETS.find((preset) => preset.id === id) ?? COMPARE_RUBRIC_PRESETS[0];
}

export interface CompareAttempt {
  /** Stable id of the attempt (model or harness run). */
  id: string;
  /** Model that produced it, used only for the "judged by itself" flag. */
  model: string;
  answer: string;
  diff: string;
}

const judgeScoreSchema = z.strictObject({
  attempt: z.string().regex(/^[A-Z]$/u),
  criterion: z.string(),
  score: z.number().min(0).max(10),
  reason: z.string().max(600).default(""),
});
export const judgeOutputSchema = z.strictObject({ scores: z.array(judgeScoreSchema) });

export interface BlindedAttempts {
  /** Letter -> attempt id, in the order shown to the judge. */
  labels: Record<string, string>;
  prompt: string;
}

/** Deterministic shuffle from a numeric seed so a run can be replayed. */
function shuffled<T>(items: readonly T[], seed: number): T[] {
  const result = [...items];
  let state = seed >>> 0 || 1;
  for (let index = result.length - 1; index > 0; index--) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const swap = state % (index + 1);
    [result[index], result[swap]] = [result[swap] as T, result[index] as T];
  }
  return result;
}

export function buildJudgePrompt(task: string, rubric: Rubric, attempts: readonly CompareAttempt[], seed: number): BlindedAttempts {
  if (attempts.length < 2 || attempts.length > 26) throw new Error("Judging needs 2 to 26 attempts.");
  const order = shuffled(attempts, seed);
  const labels: Record<string, string> = {};
  const sections = order.map((attempt, index) => {
    const letter = String.fromCharCode(65 + index);
    labels[letter] = attempt.id;
    return `## Attempt ${letter}\n### Answer\n${attempt.answer}\n### Diff\n${attempt.diff}`;
  });
  const criteria = rubric.map((criterion) => `- ${criterion.id}: ${criterion.label} (weight ${criterion.weight})`).join("\n");
  const prompt = [
    "You are judging several attempts at the same task. Score each attempt on every criterion from 0 to 10.",
    "Attempts are anonymous; do not guess who wrote them.",
    `Task:\n${task}`,
    `Rubric:\n${criteria}`,
    sections.join("\n\n"),
    'Reply with JSON only: {"scores":[{"attempt":"A","criterion":"<id>","score":0-10,"reason":"<one sentence>"}]} with exactly one entry per attempt and criterion.',
  ].join("\n\n");
  return { labels, prompt };
}

export interface AttemptScore {
  attemptId: string;
  weightedMean: number;
  rank: number;
  byCriterion: Record<string, { score: number; reason: string }>;
  judgedBySelf: boolean;
}

export type Scorecard = { ok: true; attempts: AttemptScore[] } | { ok: false; problem: string };

export function buildScorecard(rawJudgeOutput: unknown, rubric: Rubric, blinded: BlindedAttempts, attempts: readonly CompareAttempt[], judgeModel: string): Scorecard {
  const parsed = judgeOutputSchema.safeParse(rawJudgeOutput);
  if (!parsed.success) return { ok: false, problem: "The judge's reply was not the expected scores JSON." };
  const seen = new Map<string, { score: number; reason: string }>();
  for (const entry of parsed.data.scores) {
    if (!(entry.attempt in blinded.labels)) return { ok: false, problem: `The judge scored an unknown attempt ${entry.attempt}.` };
    if (!rubric.some((criterion) => criterion.id === entry.criterion)) return { ok: false, problem: `The judge used an unknown criterion ${entry.criterion}.` };
    const key = `${entry.attempt}/${entry.criterion}`;
    if (seen.has(key)) return { ok: false, problem: `The judge scored ${key} twice.` };
    seen.set(key, { score: entry.score, reason: entry.reason });
  }
  const totalWeight = rubric.reduce((sum, criterion) => sum + criterion.weight, 0);
  const scored: AttemptScore[] = [];
  for (const [letter, attemptId] of Object.entries(blinded.labels)) {
    const byCriterion: AttemptScore["byCriterion"] = {};
    let sum = 0;
    for (const criterion of rubric) {
      const entry = seen.get(`${letter}/${criterion.id}`);
      if (!entry) return { ok: false, problem: `The judge left out ${letter}/${criterion.id}.` };
      byCriterion[criterion.id] = entry;
      sum += entry.score * criterion.weight;
    }
    const model = attempts.find((attempt) => attempt.id === attemptId)?.model;
    scored.push({ attemptId, weightedMean: Math.round((sum / totalWeight) * 100) / 100, rank: 0, byCriterion, judgedBySelf: model === judgeModel });
  }
  const ordered = [...scored].sort((left, right) => right.weightedMean - left.weightedMean);
  for (const item of scored) item.rank = 1 + ordered.filter((other) => other.weightedMean > item.weightedMean).length;
  return { ok: true, attempts: scored };
}

export interface SynthesisProposal {
  status: "proposed";
  diff: string;
  note: string;
  fromAttempts: string[];
}

export function buildSynthesisPrompt(task: string, chosen: readonly CompareAttempt[]): string {
  if (chosen.length < 2) throw new Error("Synthesis needs at least two attempts.");
  const parts = chosen.map((attempt, index) => `## Attempt ${index + 1}\n${attempt.diff}`).join("\n\n");
  return [
    "Merge the best ideas of these attempts into one unified diff for the task. Do not invent changes none of them made.",
    `Task:\n${task}`,
    parts,
    'Reply with JSON only: {"diff":"<unified diff>","note":"<what came from which attempt>"}.',
  ].join("\n\n");
}

export function parseSynthesis(raw: unknown, chosen: readonly CompareAttempt[]): SynthesisProposal | { problem: string } {
  const parsed = z.strictObject({ diff: z.string().min(1).max(500_000), note: z.string().max(2000).default("") }).safeParse(raw);
  if (!parsed.success) return { problem: "The judge's merge reply was not the expected diff JSON." };
  return { status: "proposed", diff: parsed.data.diff, note: parsed.data.note, fromAttempts: chosen.map((attempt) => attempt.id) };
}

// ── The stored judgement of an attempt set (specs/compare-judge-scorecards.md) ──

export type AttemptJudgeStatus = "running" | "done" | "failed";

export interface CompareJudgeModelRef {
  providerId: string;
  modelId: string;
}

/** The judge's merge of several attempts, kept until the user applies or dismisses it. */
export interface CompareJudgeSynthesis {
  status: "proposed" | "applied" | "dismissed";
  diff: string;
  note: string;
  fromAttempts: string[];
  /** SHA-256 of `diff`; applying refuses a proposal that changed since it was shown. */
  patchHash: string;
  createdAt: number;
  appliedAt?: number;
}

export interface AttemptJudgeState {
  status: AttemptJudgeStatus;
  rubricId: string;
  rubric: Rubric;
  /** The model the user picked; absent means the Host's reviewer model. */
  judgeModel?: CompareJudgeModelRef;
  /** The model that answered. */
  model?: CompareJudgeModelRef;
  scorecards?: AttemptScore[];
  error?: string;
  startedAt?: number;
  finishedAt?: number;
  usage?: { inputTokens: number; outputTokens: number; totalTokens: number };
  synthesis?: CompareJudgeSynthesis;
}

export interface AttemptJudgeRequest {
  setId: string;
  judgeModel?: CompareJudgeModelRef;
  /** One of `COMPARE_RUBRIC_PRESETS`; absent means balanced. */
  rubricId?: string;
  /** Defaults to every attempt that finished. */
  attemptIds?: string[];
}

export interface AttemptSynthesisRequest {
  setId: string;
  /** Defaults to the two best-scored attempts (or the two most recent finished ones). */
  attemptIds?: string[];
}

/** Why a request names an invalid model, or null. */
export function judgeModelProblem(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "The judge model is not valid.";
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.providerId !== "string" || !candidate.providerId.trim()) return "The judge model has no provider.";
  if (typeof candidate.modelId !== "string" || !candidate.modelId.trim()) return "The judge model has no model id.";
  return null;
}
