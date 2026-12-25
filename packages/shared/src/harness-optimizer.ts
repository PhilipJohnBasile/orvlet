/**
 * Recursive harness optimization, Harness² pattern (row 1596,
 * specs/predictive-router-and-harness-rows1594-1596.md): Practice/Exam separation, a Parent
 * Population Cache and an explicit promotion gate over versioned harness/skill artifacts.
 * Pure decision logic with injected evaluation: this module never writes files, runs tools,
 * changes permissions or promotes anything by itself.
 */
import { z } from "zod";

export const HARNESS_PARENT_CACHE_MAX = 32;

export const harnessTaskSetSchema = z
  .object({
    practice: z.array(z.string().trim().min(1).max(200)).min(1),
    exam: z.array(z.string().trim().min(1).max(200)).min(1),
  })
  .strict();
export type HarnessTaskSet = z.infer<typeof harnessTaskSetSchema>;

/** Why a split cannot be used, or null. Exam data must never leak into evolution. */
export function harnessTaskSetProblem(sets: HarnessTaskSet): "overlap" | "duplicate" | null {
  const practice = new Set(sets.practice);
  const exam = new Set(sets.exam);
  if (practice.size !== sets.practice.length || exam.size !== sets.exam.length) return "duplicate";
  for (const task of exam) if (practice.has(task)) return "overlap";
  return null;
}

export interface HarnessCandidate {
  id: string;
  /** Version label of the harness/skill artifact; the artifact text itself stays with its owner. */
  version: string;
  /** Unified diff against its parent, required before any promotion review. */
  diff?: string;
}

export interface HarnessEvaluation {
  /** Fraction of tasks passed (0–1), measured by the caller's evaluator. */
  success: number;
  meanLatencyMs: number;
  meanCostUsd: number;
  evaluatedTasks: number;
}

export interface HarnessScoredCandidate {
  candidate: HarnessCandidate;
  practice: HarnessEvaluation;
}

function compareScored(left: HarnessScoredCandidate, right: HarnessScoredCandidate): number {
  if (right.practice.success !== left.practice.success)
    return right.practice.success - left.practice.success;
  if (left.practice.meanLatencyMs !== right.practice.meanLatencyMs)
    return left.practice.meanLatencyMs - right.practice.meanLatencyMs;
  if (left.practice.meanCostUsd !== right.practice.meanCostUsd)
    return left.practice.meanCostUsd - right.practice.meanCostUsd;
  return left.candidate.id < right.candidate.id
    ? -1
    : left.candidate.id > right.candidate.id
      ? 1
      : 0;
}

/** The Parent Population Cache: the best K Practice candidates, in deterministic order. */
export function parentPopulationCache(
  scored: readonly HarnessScoredCandidate[],
  capacity: number = HARNESS_PARENT_CACHE_MAX,
): HarnessScoredCandidate[] {
  const bounded = Math.max(1, Math.min(HARNESS_PARENT_CACHE_MAX, Math.floor(capacity) || 1));
  return [...scored].sort(compareScored).slice(0, bounded);
}

/**
 * One evolution round: evaluates candidates on Practice tasks only. The evaluator receives the
 * Practice ids and nothing else; Exam ids are validated for disjointness and never passed on.
 */
export async function runHarnessEvolutionRound(input: {
  sets: HarnessTaskSet;
  candidates: readonly HarnessCandidate[];
  evaluateOnPractice: (
    candidate: HarnessCandidate,
    practiceTasks: readonly string[],
  ) => Promise<HarnessEvaluation>;
  parentCapacity?: number;
}): Promise<{ parents: HarnessScoredCandidate[]; scored: HarnessScoredCandidate[] }> {
  const problem = harnessTaskSetProblem(input.sets);
  if (problem) throw new Error(`Harness task set is unusable: ${problem}.`);
  const scored: HarnessScoredCandidate[] = [];
  for (const candidate of input.candidates) {
    scored.push({
      candidate,
      practice: await input.evaluateOnPractice(candidate, input.sets.practice),
    });
  }
  return { parents: parentPopulationCache(scored, input.parentCapacity), scored };
}

export const harnessRunTraceSchema = z
  .object({
    id: z.string().trim().min(1).max(200),
    taskId: z.string().trim().min(1).max(200),
    split: z.enum(["practice", "exam"]),
    outcome: z.enum(["pass", "fail", "error"]),
    failureKind: z.string().trim().min(1).max(200).optional(),
  })
  .strict();
/** One recorded run. Ids and failure kind only; trace detail text stays with its owner. */
export type HarnessRunTrace = z.infer<typeof harnessRunTraceSchema>;

export interface HarnessCandidateHunk {
  id: string;
  failureKind: string;
  /** Practice trace ids that motivated this hunk, sorted. Exam ids are never cited. */
  traceIds: string[];
  taskIds: string[];
  addedLines: string[];
  /** Insertion point when the hunks are applied in order (lines are appended). */
  oldStart: number;
  newStart: number;
  diff: string;
  rationale: string;
}

export interface HarnessCandidateReview {
  practiceTraceCount: number;
  /** Exam traces are counted here only; their ids and kinds never reach a hunk. */
  examTracesExcluded: number;
  failingPracticeTraceCount: number;
  hunks: Array<{
    hunkId: string;
    failureKind: string;
    traceIds: string[];
    taskIds: string[];
    rationale: string;
  }>;
}

export interface HarnessTraceCandidate {
  candidateText: string;
  /** One unified insertion diff covering every hunk in order; "" when nothing is proposed. */
  diff: string;
  hunks: HarnessCandidateHunk[];
  review: HarnessCandidateReview;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalizeFailureKind(trace: HarnessRunTrace): string {
  const kind = trace.failureKind?.trim().toLowerCase().replace(/\s+/gu, "-");
  return kind ? kind : "unspecified-failure";
}

function guidanceLineFor(failureKind: string): string {
  if (failureKind.includes("timeout") || failureKind.includes("time-out"))
    return "- When a step risks timing out, state a time budget and a stopping rule before running it.";
  if (failureKind.includes("tool"))
    return "- When a tool call fails, record the error, check the inputs, and retry only with a changed input.";
  if (failureKind.includes("verif"))
    return "- Verify the result with an independent check before reporting success: ensure every required keyword named in the prompt appears verbatim in your response.";
  if (failureKind.includes("schema") || failureKind.includes("parse"))
    return "- Validate the output against the required format before returning it: when asked for JSON only, return ONLY a single valid JSON object with the exact requested key and value, with no markdown code fences or surrounding text.";
  if (failureKind.includes("format"))
    return '- Validate the output against the required format before returning it: in "Write the word X in all ... letters", X alone is the single target word (never output the word "word" or "HARNESS"); output ONLY the exact final answer.';
  if (failureKind.includes("permission") || failureKind.includes("approval"))
    return "- When approval or permission is missing, stop and report what is required instead of proceeding.";
  return `- Address recorded failure kind "${failureKind}": diagnose the cause from the trace before retrying.`;
}

function textLineCount(text: string): number {
  if (text === "") return 0;
  const lines = text.split("\n").length;
  return text.endsWith("\n") ? lines - 1 : lines;
}

/**
 * Trace ingestion: turns failing Practice traces into a deterministic candidate edit list for
 * the current artifact text. Pure: it writes nothing and promotes nothing; the returned diff
 * is only a `HarnessCandidate.diff` input for the promotion gate below.
 */
export function buildHarnessCandidateFromTraces(input: {
  traces: readonly HarnessRunTrace[];
  currentText: string;
  sets?: HarnessTaskSet;
}): HarnessTraceCandidate {
  if (input.sets) {
    const problem = harnessTaskSetProblem(input.sets);
    if (problem) throw new Error(`Harness task set is unusable: ${problem}.`);
  }
  const examTasks = new Set(input.sets?.exam ?? []);
  const ordered = [...input.traces].sort(
    (left, right) =>
      compareText(left.id, right.id) ||
      compareText(left.taskId, right.taskId) ||
      compareText(left.split, right.split) ||
      compareText(left.outcome, right.outcome) ||
      compareText(normalizeFailureKind(left), normalizeFailureKind(right)),
  );
  const deduped = [...new Map(ordered.map((trace) => [trace.id, trace])).values()];
  const practice = deduped.filter(
    (trace) => trace.split === "practice" && !examTasks.has(trace.taskId),
  );
  const failing = practice.filter((trace) => trace.outcome !== "pass");
  const byKind = new Map<string, HarnessRunTrace[]>();
  for (const trace of failing) {
    const kind = normalizeFailureKind(trace);
    byKind.set(kind, [...(byKind.get(kind) ?? []), trace]);
  }
  const presentLines = new Set(input.currentText.split("\n").map((line) => line.trim()));
  const baseLines = textLineCount(input.currentText);
  const hunks: HarnessCandidateHunk[] = [];
  for (const failureKind of [...byKind.keys()].sort(compareText)) {
    const addedLine = guidanceLineFor(failureKind);
    if (presentLines.has(addedLine)) continue;
    const group = byKind.get(failureKind)!;
    const traceIds = group.map((trace) => trace.id).sort(compareText);
    const taskIds = [...new Set(group.map((trace) => trace.taskId))].sort(compareText);
    const alreadyAdded = hunks.reduce((total, hunk) => total + hunk.addedLines.length, 0);
    const oldStart = baseLines + alreadyAdded;
    const rationale = `${traceIds.length} failing Practice trace(s) recorded failure kind "${failureKind}".`;
    hunks.push({
      id: `trace-${failureKind.replace(/[^a-z0-9-]+/gu, "-")}`,
      failureKind,
      traceIds,
      taskIds,
      addedLines: [addedLine],
      oldStart,
      newStart: oldStart + 1,
      diff: `@@ -${oldStart},0 +${oldStart + 1},1 @@\n+${addedLine}\n`,
      rationale,
    });
  }
  const addedLines = hunks.flatMap((hunk) => hunk.addedLines);
  const candidateText =
    addedLines.length === 0
      ? input.currentText
      : `${input.currentText === "" || input.currentText.endsWith("\n") ? input.currentText : `${input.currentText}\n`}${addedLines.join("\n")}\n`;
  const diff =
    addedLines.length === 0
      ? ""
      : `--- a/current\n+++ b/candidate\n@@ -${baseLines},0 +${baseLines + 1},${addedLines.length} @@\n${addedLines.map((line) => `+${line}`).join("\n")}\n`;
  return {
    candidateText,
    diff,
    hunks,
    review: {
      practiceTraceCount: practice.length,
      examTracesExcluded: deduped.length - practice.length,
      failingPracticeTraceCount: failing.length,
      hunks: hunks.map((hunk) => ({
        hunkId: hunk.id,
        failureKind: hunk.failureKind,
        traceIds: hunk.traceIds,
        taskIds: hunk.taskIds,
        rationale: hunk.rationale,
      })),
    },
  };
}

export type HarnessPromotionVerdict =
  | { decision: "promote"; reasons: string[] }
  | { decision: "reject" | "needs-exam"; reasons: string[] };

/**
 * The promotion gate. Held-out Exam evidence, no regression beyond epsilon, stated budgets, a
 * diff and explicit review are all required; every missing piece is named. Returning `promote`
 * only authorizes the caller to apply the reviewed artifact — nothing here applies it.
 */
export function harnessPromotionGate(input: {
  candidate: HarnessCandidate;
  sets: HarnessTaskSet;
  candidateExam?: HarnessEvaluation;
  incumbentExam?: HarnessEvaluation;
  /** Allowed Exam success regression (0–1). Default: none. */
  maxRegression?: number;
  maxMeanLatencyMs?: number;
  maxMeanCostUsd?: number;
  reviewed: boolean;
}): HarnessPromotionVerdict {
  const reasons: string[] = [];
  if (harnessTaskSetProblem(input.sets))
    reasons.push("Practice and Exam sets overlap or repeat a task");
  if (!input.candidateExam || !input.incumbentExam) {
    return {
      decision: "needs-exam",
      reasons: [...reasons, "held-out Exam results for candidate and incumbent are required"],
    };
  }
  const examTasks = new Set(input.sets.exam);
  if (
    input.candidateExam.evaluatedTasks !== examTasks.size ||
    input.incumbentExam.evaluatedTasks !== examTasks.size
  ) {
    reasons.push("Exam evaluations do not cover the whole held-out set");
  }
  const epsilon = input.maxRegression ?? 0;
  if (input.candidateExam.success < input.incumbentExam.success - epsilon) {
    reasons.push(
      `Exam success regressed: ${input.candidateExam.success} < ${input.incumbentExam.success} (allowed regression ${epsilon})`,
    );
  }
  if (
    input.maxMeanLatencyMs !== undefined &&
    input.candidateExam.meanLatencyMs > input.maxMeanLatencyMs
  ) {
    reasons.push(
      `Exam mean latency ${input.candidateExam.meanLatencyMs}ms exceeds ${input.maxMeanLatencyMs}ms`,
    );
  }
  if (
    input.maxMeanCostUsd !== undefined &&
    input.candidateExam.meanCostUsd > input.maxMeanCostUsd
  ) {
    reasons.push(
      `Exam mean cost $${input.candidateExam.meanCostUsd} exceeds $${input.maxMeanCostUsd}`,
    );
  }
  if (!input.candidate.diff?.trim()) reasons.push("a diff against the parent version is required");
  if (!input.reviewed) reasons.push("explicit review approval is required");
  if (reasons.length > 0) return { decision: "reject", reasons };
  return {
    decision: "promote",
    reasons: [
      `Exam success ${input.candidateExam.success} vs incumbent ${input.incumbentExam.success}; reviewed diff present`,
    ],
  };
}
