/**
 * Live evolution consumer (row 1596, specs/predictive-router-and-harness-rows1594-1596.md,
 * "Live evolution consumer"): the one consumer that runs the bounded Harness² loop against
 * real task outcomes. A versioned task suite with deterministic verifiers is graded against
 * answers from an injected generator port (the live driver binds it to a local model
 * endpoint; unit tests bind it to a scripted generator and label the receipt `synthetic`).
 * Pure decision logic: no I/O, no clock, no unseeded randomness, and no self-promotion —
 * the caller's `reviewed` flag reaches the existing promotion gate untouched.
 */
import { z } from "zod";
import {
  runHarnessEvolutionLoop,
  splitHarnessPracticeValidation,
  type HarnessEvolvableCandidate,
  type HarnessEvolutionResult,
  type HarnessLoopEvaluator,
} from "./harness-evolution.js";
import {
  buildHarnessCandidateFromTraces,
  harnessPromotionGate,
  harnessTaskSetProblem,
  type HarnessCandidateHunk,
  type HarnessEvaluation,
  type HarnessRunTrace,
  type HarnessTaskSet,
} from "./harness-optimizer.js";

/** How the graded outcomes were produced. A receipt never upgrades its own provenance. */
export const harnessOutcomeSourceSchema = z.enum([
  "live-local-model",
  "recorded-trace",
  "synthetic",
]);
export type HarnessOutcomeSource = z.infer<typeof harnessOutcomeSourceSchema>;

export const harnessTaskVerifierSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("exact"), value: z.string().min(1).max(500) }).strict(),
  z.object({ kind: z.literal("contains"), value: z.string().min(1).max(500) }).strict(),
  z
    .object({
      kind: z.literal("json-field-equals"),
      field: z.string().trim().min(1).max(100),
      value: z.union([z.string().max(500), z.number(), z.boolean()]),
    })
    .strict(),
]);
export type HarnessTaskVerifier = z.infer<typeof harnessTaskVerifierSchema>;

export const harnessTaskCaseSchema = z
  .object({
    id: z.string().trim().min(1).max(200),
    prompt: z.string().min(1).max(4_000),
    verifier: harnessTaskVerifierSchema,
    /** Normalized failure kind recorded on the trace when this case fails. */
    failureKind: z.string().trim().min(1).max(200),
  })
  .strict();
/** One versioned task: a prompt plus the deterministic rule that grades its answer. */
export type HarnessTaskCase = z.infer<typeof harnessTaskCaseSchema>;

export interface HarnessTaskOutcome {
  taskId: string;
  pass: boolean;
  failureKind?: string;
  latencyMs: number;
  /** Caller-supplied hash of the model's output text; the text itself is never recorded. */
  outputHash?: string;
}

/** Grades one answer with the case verifier. Pure and total: malformed output fails cleanly. */
export function verifyHarnessTaskOutput(
  taskCase: HarnessTaskCase,
  output: string,
): { pass: boolean; failureKind?: string } {
  const verifier = taskCase.verifier;
  let pass = false;
  if (verifier.kind === "exact") {
    pass = output.trim() === verifier.value.trim();
  } else if (verifier.kind === "contains") {
    pass = output.toLowerCase().includes(verifier.value.toLowerCase());
  } else {
    try {
      const start = output.indexOf("{");
      const end = output.lastIndexOf("}");
      const parsed: unknown =
        start >= 0 && end > start ? JSON.parse(output.slice(start, end + 1)) : null;
      pass =
        typeof parsed === "object" &&
        parsed !== null &&
        (parsed as Record<string, unknown>)[verifier.field] === verifier.value;
    } catch {
      pass = false;
    }
  }
  return pass ? { pass: true } : { pass: false, failureKind: taskCase.failureKind };
}

/** Recorded-run traces from graded outcomes, in the optimizer's existing trace shape. */
export function buildHarnessTracesFromOutcomes(input: {
  outcomes: readonly HarnessTaskOutcome[];
  split: "practice" | "exam";
  traceIdPrefix: string;
}): HarnessRunTrace[] {
  return input.outcomes.map((outcome) => ({
    id: `${input.traceIdPrefix}-${outcome.taskId}`,
    taskId: outcome.taskId,
    split: input.split,
    outcome: outcome.pass ? ("pass" as const) : ("fail" as const),
    ...(outcome.pass ? {} : { failureKind: outcome.failureKind ?? "unspecified-failure" }),
  }));
}

/**
 * The generator port: one bounded answer for one task under one candidate harness. The
 * candidate text is the system prompt and its numeric params are generation options, so a
 * mutation is exactly what the model sees. Implementations own any real endpoint call.
 */
export type HarnessTaskGenerator = (input: {
  candidate: HarnessEvolvableCandidate;
  taskCase: HarnessTaskCase;
}) => Promise<{ text: string; latencyMs: number; outputHash?: string }>;

export interface HarnessOutcomeEvaluator {
  evaluate: HarnessLoopEvaluator;
  evaluateOnExam: (
    candidate: HarnessEvolvableCandidate,
    examTasks: readonly string[],
  ) => Promise<HarnessEvaluation>;
  /** Every graded outcome so far, in grading order (ids, hashes and latencies only). */
  outcomes: HarnessTaskOutcome[];
}

/** Builds the loop/Exam evaluators over one generator; unknown task ids are refused loudly. */
export function createHarnessOutcomeEvaluator(input: {
  cases: readonly HarnessTaskCase[];
  generate: HarnessTaskGenerator;
}): HarnessOutcomeEvaluator {
  const byId = new Map(input.cases.map((taskCase) => [taskCase.id, taskCase]));
  const outcomes: HarnessTaskOutcome[] = [];
  const run = async (
    candidate: HarnessEvolvableCandidate,
    tasks: readonly string[],
  ): Promise<HarnessEvaluation> => {
    let passes = 0;
    let latencyTotal = 0;
    for (const taskId of tasks) {
      const taskCase = byId.get(taskId);
      if (!taskCase) throw new Error(`Harness task case not found: ${taskId}.`);
      const generated = await input.generate({ candidate, taskCase });
      const verdict = verifyHarnessTaskOutput(taskCase, generated.text);
      if (verdict.pass) passes += 1;
      latencyTotal += Math.max(0, generated.latencyMs);
      outcomes.push({
        taskId,
        pass: verdict.pass,
        ...(verdict.failureKind ? { failureKind: verdict.failureKind } : {}),
        latencyMs: Math.max(0, generated.latencyMs),
        ...(generated.outputHash ? { outputHash: generated.outputHash } : {}),
      });
    }
    return {
      success: tasks.length === 0 ? 0 : passes / tasks.length,
      meanLatencyMs: tasks.length === 0 ? 0 : latencyTotal / tasks.length,
      meanCostUsd: 0,
      evaluatedTasks: tasks.length,
    };
  };
  return {
    evaluate: async (candidate, tasks) => run(candidate, tasks),
    evaluateOnExam: run,
    outcomes,
  };
}

// ── Diff review model ──

export const harnessDiffDispositionSchema = z.enum([
  "parent",
  "dropped",
  "best",
  "rejected-validation-regression",
]);
export type HarnessDiffDisposition = z.infer<typeof harnessDiffDispositionSchema>;

export const harnessDiffReviewSchema = z
  .object({
    round: z.number().int().nonnegative(),
    candidateId: z.string().min(1).max(400),
    parentId: z.string().min(1).max(400).nullable(),
    disposition: harnessDiffDispositionSchema,
    diff: z.string().max(40_000),
    addedLines: z.array(z.string().max(1_000)).max(64),
    paramChanges: z
      .array(z.object({ key: z.string().max(200), before: z.number(), after: z.number() }).strict())
      .max(64),
    appliedHunks: z
      .array(
        z
          .object({
            hunkId: z.string().max(400),
            failureKind: z.string().max(200),
            traceIds: z.array(z.string().max(200)).max(64),
          })
          .strict(),
      )
      .max(64),
    practiceSuccess: z.number().min(0).max(1).optional(),
  })
  .strict();
/** One reviewable diff record per generated candidate; the typed review surface (no new UI). */
export type HarnessDiffReview = z.infer<typeof harnessDiffReviewSchema>;

/** Per-round diff reviews for one finished evolution run, in lineage (generation) order. */
export function buildHarnessDiffReviews(input: {
  result: HarnessEvolutionResult;
  candidatesById: ReadonlyMap<string, HarnessEvolvableCandidate>;
  hunks: readonly HarnessCandidateHunk[];
  /** The loop best when the consumer rejected it on validation (see run result below). */
  rejectedBestId?: string;
}): HarnessDiffReview[] {
  const hunkById = new Map(input.hunks.map((hunk) => [hunk.id, hunk]));
  const parentIds = new Set(input.result.rounds.flatMap((round) => round.parentIds));
  const reviews: HarnessDiffReview[] = [];
  for (const entry of input.result.lineage) {
    if (entry.round === 0) continue;
    const candidate = input.candidatesById.get(entry.candidateId);
    const parent = entry.parentId ? input.candidatesById.get(entry.parentId) : undefined;
    const paramChanges = Object.keys(entry.paramDeltas)
      .filter((key) => entry.paramDeltas[key] !== 0)
      .sort()
      .map((key) => ({
        key,
        before: parent?.params?.[key] ?? 0,
        after: candidate?.params?.[key] ?? (parent?.params?.[key] ?? 0) + entry.paramDeltas[key]!,
      }));
    const disposition: HarnessDiffDisposition =
      entry.candidateId === input.rejectedBestId
        ? "rejected-validation-regression"
        : entry.candidateId === input.result.best?.candidate.id
          ? "best"
          : parentIds.has(entry.candidateId)
            ? "parent"
            : "dropped";
    reviews.push({
      round: entry.round,
      candidateId: entry.candidateId,
      parentId: entry.parentId,
      disposition,
      diff: candidate?.diff ?? "",
      addedLines: entry.appliedHunkIds.flatMap((hunkId) => hunkById.get(hunkId)?.addedLines ?? []),
      paramChanges,
      appliedHunks: entry.appliedHunkIds.flatMap((hunkId) => {
        const hunk = hunkById.get(hunkId);
        return hunk
          ? [{ hunkId, failureKind: hunk.failureKind, traceIds: [...hunk.traceIds] }]
          : [];
      }),
      ...(entry.practiceSuccess !== undefined ? { practiceSuccess: entry.practiceSuccess } : {}),
    });
  }
  return reviews;
}

// ── Consumer run ──
export interface HarnessConsumerRun {
  result: HarnessEvolutionResult;
  /** The loop best, unless validation rejected it; null when there is no acceptable winner. */
  winner: HarnessEvolutionResult["best"];
  validationRejected: boolean;
  rejectionReasons: string[];
  diffReviews: HarnessDiffReview[];
  /** Practice traces graded from the incumbent before evolution (the hunk evidence). */
  seedTraces: HarnessRunTrace[];
  outcomes: HarnessTaskOutcome[];
  split: { train: string[]; validation: string[] };
  /** Held-out Exam evaluations of the winner and the incumbent, when the Exam gate ran. */
  exam?: { winner: HarnessEvaluation; incumbent: HarnessEvaluation };
}

/**
 * One full consumer run: grades the incumbent on Practice for trace evidence, derives hunks,
 * evolves for multiple rounds through the bounded loop, then rejects a Practice winner that
 * regresses on validation. Promotion still requires the caller's Exam evidence and explicit
 * `reviewed` flag through the existing gate; this function never sets either itself beyond
 * forwarding what the caller supplied.
 */
export async function runHarnessEvolutionConsumer(input: {
  sets: HarnessTaskSet;
  cases: readonly HarnessTaskCase[];
  incumbent: HarnessEvolvableCandidate;
  generate: HarnessTaskGenerator;
  seed: string | number;
  maxRounds?: number;
  populationPerParent?: number;
  parentCapacity?: number;
  validationCount?: number;
  /** Allowed validation regression for the winner (0–1). Default: none. */
  maxValidationRegression?: number;
  /** Run the existing promotion gate after evolution (Exam port). Default: false. */
  withExamGate?: boolean;
  maxRegression?: number;
  maxMeanLatencyMs?: number;
  maxMeanCostUsd?: number;
  /** Explicit human review approval; forwarded untouched. Default: false. */
  reviewed?: boolean;
}): Promise<HarnessConsumerRun> {
  const problem = harnessTaskSetProblem(input.sets);
  if (problem) throw new Error(`Harness task set is unusable: ${problem}.`);
  const caseIds = new Set(input.cases.map((taskCase) => taskCase.id));
  for (const taskId of [...input.sets.practice, ...input.sets.exam]) {
    if (!caseIds.has(taskId)) throw new Error(`Harness task case not found: ${taskId}.`);
  }
  const evaluator = createHarnessOutcomeEvaluator({
    cases: input.cases,
    generate: input.generate,
  });
  // Seed evidence: the incumbent's real outcomes on generation-visible Practice (train) only,
  // graded before any mutation exists. Validation tasks are never graded into trace evidence,
  // so the validation set cannot influence mutation even through the seed hunks.
  const splitEarly = splitHarnessPracticeValidation({
    sets: input.sets,
    seed: input.seed,
    validationCount: input.validationCount,
  });
  const seedStart = evaluator.outcomes.length;
  await evaluator.evaluate(input.incumbent, splitEarly.train, "practice");
  const seedTraces = buildHarnessTracesFromOutcomes({
    outcomes: evaluator.outcomes.slice(seedStart),
    split: "practice",
    traceIdPrefix: "seed",
  });
  const { hunks } = buildHarnessCandidateFromTraces({
    traces: seedTraces,
    currentText: input.incumbent.text,
    sets: input.sets,
  });
  const candidatesById = new Map<string, HarnessEvolvableCandidate>([
    [input.incumbent.id, input.incumbent],
  ]);
  const trackingEvaluate: HarnessLoopEvaluator = async (candidate, tasks, split) => {
    candidatesById.set(candidate.id, candidate);
    return evaluator.evaluate(candidate, tasks, split);
  };
  const split = splitEarly;
  const result = await runHarnessEvolutionLoop({
    sets: input.sets,
    incumbent: input.incumbent,
    hunks,
    seed: input.seed,
    evaluate: trackingEvaluate,
    maxRounds: input.maxRounds,
    populationPerParent: input.populationPerParent,
    parentCapacity: input.parentCapacity,
    validationCount: input.validationCount,
    // The Exam gate runs only for a winner that survives validation; that ordering is decided
    // below, so the loop itself is invoked without the Exam port and cannot promote early.
    reviewed: false,
  });
  const epsilon = input.maxValidationRegression ?? 0;
  const rejectionReasons: string[] = [];
  let validationRejected = false;
  if (
    result.best &&
    result.validation.best &&
    result.validation.incumbent &&
    result.validation.best.success < result.validation.incumbent.success - epsilon
  ) {
    validationRejected = true;
    rejectionReasons.push(
      `Validation success regressed: ${result.validation.best.success} < ${result.validation.incumbent.success} (allowed regression ${epsilon})`,
    );
  }
  const winner = validationRejected ? null : result.best;
  let finalResult = result;
  let exam: HarnessConsumerRun["exam"];
  if (winner && input.withExamGate) {
    // Gate inputs only: evolution is already fixed, Exam evidence cannot change it.
    const candidateExam = await evaluator.evaluateOnExam(winner.candidate, input.sets.exam);
    const incumbentExam = await evaluator.evaluateOnExam(input.incumbent, input.sets.exam);
    const promotion = harnessPromotionGate({
      candidate: winner.candidate,
      sets: input.sets,
      candidateExam,
      incumbentExam,
      maxRegression: input.maxRegression,
      maxMeanLatencyMs: input.maxMeanLatencyMs,
      maxMeanCostUsd: input.maxMeanCostUsd,
      reviewed: input.reviewed ?? false,
    });
    finalResult = { ...result, promotion, promoted: promotion.decision === "promote" };
    exam = { winner: candidateExam, incumbent: incumbentExam };
  }
  return {
    result: finalResult,
    winner,
    validationRejected,
    rejectionReasons,
    diffReviews: buildHarnessDiffReviews({
      result,
      candidatesById,
      hunks,
      ...(validationRejected && result.best ? { rejectedBestId: result.best.candidate.id } : {}),
    }),
    seedTraces,
    outcomes: evaluator.outcomes,
    split,
    ...(exam ? { exam } : {}),
  };
}
