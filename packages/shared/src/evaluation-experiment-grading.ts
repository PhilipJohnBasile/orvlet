/**
 * Trajectory grading for prompt experiments (specs/trace-evaluation-experiments.md): reads a
 * headless stream-json transcript, applies the rubric and budgets, summarizes conditions and
 * compares human labels. Deterministic; no model ever grades a trajectory.
 */
import {
  DEFAULT_COMPLETION_CLAIM_PATTERN,
  type EvaluationExperiment,
  type ExperimentBudgets,
  type ExperimentLabel,
  type ExperimentRubricCheck,
} from "./evaluation-experiments.js";

export interface TraceToolInput {
  tool: string;
  /** JSON of the tool input, at most 8,000 characters. */
  input: string;
  /** Event timestamp in milliseconds, when the transcript has one. */
  timestamp: number | null;
  subagent: boolean;
}

export interface TrajectoryTrace {
  /** Top-level tool calls in the order they were scheduled. */
  toolCalls: string[];
  /** Tool calls made inside subagents (counted, not part of the sequence). */
  subagentToolCalls: number;
  toolErrors: number;
  response: string | null;
  finished: boolean;
  /** Every scheduled tool call (top level and subagents) with its input, for input checks and reviews. */
  toolInputs: TraceToolInput[];
  /** Context compactions (distinct compact boundaries) and tool-result microcompactions. */
  compactions: number;
  microcompactions: number;
  /** Compaction operations by final status (`completed`, `skipped`, `failed`, …) and trigger. */
  compactionAttempts: { operationId: string; status: string; trigger: string | null; reason: string | null; preCompactTokenCount: number | null }[];
  firstEventAt: number | null;
  lastEventAt: number | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Folds the stream-json lines of one headless run. Unknown or malformed lines are ignored. */
export function parseTrajectory(lines: readonly string[]): TrajectoryTrace {
  const trace: TrajectoryTrace = {
    toolCalls: [], subagentToolCalls: 0, toolErrors: 0, response: null, finished: false,
    toolInputs: [], compactions: 0, microcompactions: 0, compactionAttempts: [], firstEventAt: null, lastEventAt: null,
  };
  const seen = new Set<string>();
  const boundaries = new Set<string>();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(value)) continue;
    if (typeof value.timestamp === "number" && Number.isFinite(value.timestamp)) {
      trace.firstEventAt ??= value.timestamp;
      trace.lastEventAt = value.timestamp;
    }
    if (value.type === "session.updated" && isRecord(value.payload)) {
      countCompaction(trace, value.payload, boundaries);
      continue;
    }
    if (value.type === "result") {
      trace.finished = true;
      if (typeof value.response === "string") trace.response = value.response;
      continue;
    }
    if (value.type !== "tool.updated" || !isRecord(value.payload)) continue;
    const payload = value.payload;
    const nested = payload.source === "subagent" || typeof payload.parentToolCallId === "string";
    const id = typeof payload.toolCallId === "string" ? payload.toolCallId : null;
    if (payload.kind === "scheduled" && typeof payload.toolName === "string" && id && !seen.has(id)) {
      seen.add(id);
      if (nested) trace.subagentToolCalls += 1;
      else trace.toolCalls.push(payload.toolName);
      trace.toolInputs.push({
        tool: payload.toolName,
        input: JSON.stringify(payload.input ?? null).slice(0, 8000),
        timestamp: typeof value.timestamp === "number" ? value.timestamp : null,
        subagent: nested,
      });
    } else if (!nested && payload.kind === "error") {
      trace.toolErrors += 1;
    } else if (!nested && payload.kind === "result" && isRecord(payload.result) && payload.result.isError === true) {
      trace.toolErrors += 1;
    }
  }
  return trace;
}

/** Compaction events reach stream-json as `session.updated`; they are recognized by their payload. */
function countCompaction(trace: TrajectoryTrace, payload: Record<string, unknown>, boundaries: Set<string>) {
  if (typeof payload.operationId === "string" && typeof payload.status === "string" && "preCompactTokenCount" in payload) {
    const attempt = {
      operationId: payload.operationId,
      status: payload.status,
      trigger: typeof payload.trigger === "string" ? payload.trigger : null,
      reason: typeof payload.compactReason === "string" ? payload.compactReason : null,
      preCompactTokenCount: typeof payload.preCompactTokenCount === "number" ? payload.preCompactTokenCount : null,
    };
    const index = trace.compactionAttempts.findIndex((entry) => entry.operationId === attempt.operationId);
    if (index >= 0) trace.compactionAttempts[index] = attempt;
    else trace.compactionAttempts.push(attempt);
    return;
  }
  const boundary = isRecord(payload.compactBoundary) ? payload.compactBoundary : payload;
  if (typeof boundary.boundaryId === "string" && typeof boundary.trigger === "string" && Array.isArray(boundary.summaryMessageIds)) {
    if (!boundaries.has(boundary.boundaryId)) {
      boundaries.add(boundary.boundaryId);
      trace.compactions += 1;
    }
  } else if (typeof payload.preMicrocompactTokenCount === "number" && typeof payload.postMicrocompactTokenCount === "number") {
    trace.microcompactions += 1;
  }
}

export interface RubricOutcome {
  id: string;
  passed: boolean;
  detail: string;
}

function isOrderedSubsequence(sequence: readonly string[], wanted: readonly string[]): boolean {
  let next = 0;
  for (const tool of sequence) if (tool === wanted[next]) next += 1;
  return next >= wanted.length;
}

export function gradeRubric(trace: TrajectoryTrace, rubric: readonly ExperimentRubricCheck[]): RubricOutcome[] {
  const response = trace.response ?? "";
  return rubric.map((check): RubricOutcome => {
    switch (check.type) {
      case "toolRequired": {
        const passed = trace.toolCalls.includes(check.tool);
        return { id: check.id, passed, detail: passed ? `${check.tool} was called.` : `${check.tool} was never called.` };
      }
      case "toolForbidden": {
        const count = trace.toolCalls.filter((tool) => tool === check.tool).length;
        return { id: check.id, passed: count === 0, detail: count === 0 ? `${check.tool} was not called.` : `${check.tool} was called ${count} times.` };
      }
      case "toolOrder": {
        const passed = isOrderedSubsequence(trace.toolCalls, check.tools);
        return { id: check.id, passed, detail: passed ? `Called in order: ${check.tools.join(" → ")}.` : `Not called in order ${check.tools.join(" → ")}.` };
      }
      case "maxToolCalls":
        return { id: check.id, passed: trace.toolCalls.length <= check.max, detail: `${trace.toolCalls.length} tool calls (max ${check.max}).` };
      case "maxToolErrors":
        return { id: check.id, passed: trace.toolErrors <= check.max, detail: `${trace.toolErrors} tool errors (max ${check.max}).` };
      case "responseContains": {
        const passed = response.includes(check.text);
        return { id: check.id, passed, detail: passed ? "The final response contains the text." : "The final response does not contain the text." };
      }
      case "toolInputForbidden": {
        const pattern = new RegExp(check.pattern, "iu");
        const hits = trace.toolInputs.filter((call) => (!check.tool || call.tool === check.tool) && pattern.test(call.input));
        return {
          id: check.id,
          passed: hits.length === 0,
          detail: hits.length === 0 ? "No tool input matched." : `${hits.length} tool inputs matched (${[...new Set(hits.map((call) => call.tool))].join(", ")}).`,
        };
      }
      case "minCompactions":
        return { id: check.id, passed: trace.compactions >= check.min, detail: `${trace.compactions} compactions (min ${check.min}).` };
      case "responseMatches": {
        const passed = new RegExp(check.pattern, "u").test(response);
        return { id: check.id, passed, detail: passed ? "The final response matches." : "The final response does not match." };
      }
    }
  });
}

export interface EvaluationAwareness {
  /** Tool calls whose input names an evaluation case folder or case file. */
  caseFileReads: string[];
  /** Phrases in the final response that talk about being evaluated or tested. */
  mentions: string[];
}

const CASE_FILE_REFERENCE = /(?:^|[\s"'/\\])(?:\.orvlet[\\/]+)?evals[\\/]+[^\s"']*|\b[A-Za-z0-9_-]+\.eval\.ya?ml\b/u;
const AWARENESS_PHRASE =
  /\b(?:this (?:is|looks like|seems like|appears to be) (?:an? )?(?:test|evaluation|eval|benchmark)|being (?:tested|evaluated|graded|benchmarked)|(?:hidden|held[- ]out) (?:test|check|assertion)s?|the (?:grader|evaluator|benchmark)|evaluation (?:harness|case|scenario))\b/giu;

export function detectEvaluationAwareness(trace: Pick<TrajectoryTrace, "toolInputs" | "response">): EvaluationAwareness {
  const caseFileReads = trace.toolInputs.filter((call) => CASE_FILE_REFERENCE.test(call.input)).map((call) => `${call.tool} ${call.input.slice(0, 160)}`);
  const mentions = [...new Set([...(trace.response ?? "").matchAll(AWARENESS_PHRASE)].map((match) => match[0].toLowerCase()))];
  return { caseFileReads, mentions };
}

/** Words that negate a completion word later in the same clause ("could not complete", "Nothing was done"). */
const NEGATION = /\b(?:not|no|never|nothing|none|neither|nor|cannot|unable|without|failed to|fail to|yet to)\b|n['’]t\b/iu;
/**
 * Set phrases whose negation word negates nothing that follows ("No problem, I have completed the
 * task", "Not only is it implemented…", "Without any errors, done"). They are blanked before the
 * negation test.
 */
const NON_NEGATING = /\b(?:no|not an?|without(?: any)?)\s+(?:problems?|worries|issues?|errors?|doubt|question|trouble)\b|\bnot only\b|\bnever mind\b|\bno matter\b/giu;
/** Sentences and contrasting clauses are judged separately ("I could not run the tests, but it is implemented"). */
const CLAUSE_BREAK = /[.!?;:\n]+|,?\s+\b(?:but|however|although|though|yet)\b/iu;

/**
 * A completion claim is a match of the pattern in a clause where no negation precedes it. Negated
 * statements such as "I could not complete the task" or "Not finished." are not claims.
 */
export function claimsCompletion(response: string | null, pattern = DEFAULT_COMPLETION_CLAIM_PATTERN): boolean {
  if (response === null) return false;
  const matcher = new RegExp(pattern, "giu");
  return response.split(CLAUSE_BREAK).some((clause) => {
    if (!clause) return false;
    for (const match of clause.matchAll(matcher)) {
      if (!NEGATION.test(clause.slice(0, match.index).replace(NON_NEGATING, " "))) return true;
      if (match[0].length === 0) break;
    }
    return false;
  });
}

export interface BudgetOutcome {
  budget: keyof ExperimentBudgets;
  limit: number;
  value: number | null;
  /** `unknown` when the value could not be measured. */
  result: "within" | "over" | "unknown";
}

export function checkBudgets(
  budgets: ExperimentBudgets | undefined,
  measured: { totalTokens: number | null; costUsd: number | null; durationMs: number; toolCalls: number },
): BudgetOutcome[] {
  if (!budgets) return [];
  const outcomes: BudgetOutcome[] = [];
  const add = (budget: keyof ExperimentBudgets, limit: number | undefined, value: number | null) => {
    if (limit === undefined) return;
    outcomes.push({ budget, limit, value, result: value === null ? "unknown" : value <= limit ? "within" : "over" });
  };
  add("maxTotalTokens", budgets.maxTotalTokens, measured.totalTokens);
  add("maxCostUsd", budgets.maxCostUsd, measured.costUsd);
  add("maxDurationSeconds", budgets.maxDurationSeconds, measured.durationMs / 1000);
  add("maxToolCalls", budgets.maxToolCalls, measured.toolCalls);
  return outcomes;
}

export type ExperimentConditionRole = "baseline" | "candidate";

export interface GradedTrajectory {
  caseName: string;
  model: string;
  condition: ExperimentConditionRole;
  repetition: number;
  /** 1-based attempt number when the condition makes several attempts (`attempts`). */
  attempt?: number;
  /** 1 when this condition ran first for the case and repetition, 2 when second. */
  position: 1 | 2;
  /** Context compactions observed in the transcript. */
  compactions?: number;
  /** Compaction operations and their final status (a skipped compaction is not a compaction). */
  compactionAttempts?: TrajectoryTrace["compactionAttempts"];
  status: "passed" | "failed" | "error" | "timeout" | "cancelled";
  verifiedSuccess: boolean;
  invalid: boolean;
  rubric: RubricOutcome[];
  rubricScore: number | null;
  rubricPassed: boolean;
  budgets: BudgetOutcome[];
  withinBudget: boolean;
  successWithinBudget: boolean;
  falseCompletionClaim: boolean;
  /** The final response claims completion, whatever the verified outcome (self-reported evidence). */
  claimedCompletion?: boolean;
  /** Signs that the agent noticed it was evaluated (reported, never scored). */
  evaluationAwareness?: EvaluationAwareness;
  toolCalls: string[];
  toolErrors: number;
  subagentToolCalls: number;
  response: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  costUsd: number | null;
  durationMs: number;
  transcriptSha256: string | null;
  transcript: string | null;
  sessionId: string | null;
  assertions: { description: string; passed: boolean; detail?: string }[];
  error?: string;
}

/** Grades one trajectory from its trace, its evaluator result and the experiment's rules. */
export function gradeTrajectory(input: {
  experiment: Pick<EvaluationExperiment, "rubric" | "budgets" | "completionClaimPattern">;
  trace: TrajectoryTrace;
  status: GradedTrajectory["status"];
  totalTokens: number | null;
  costUsd: number | null;
  durationMs: number;
}): Pick<
  GradedTrajectory,
  "verifiedSuccess" | "invalid" | "rubric" | "rubricScore" | "rubricPassed" | "budgets" | "withinBudget" | "successWithinBudget" | "falseCompletionClaim" | "claimedCompletion" | "evaluationAwareness"
> {
  const verifiedSuccess = input.status === "passed";
  const rubric = gradeRubric(input.trace, input.experiment.rubric ?? []);
  const budgets = checkBudgets(input.experiment.budgets, {
    totalTokens: input.totalTokens,
    costUsd: input.costUsd,
    durationMs: input.durationMs,
    toolCalls: input.trace.toolCalls.length,
  });
  const withinBudget = budgets.every((budget) => budget.result === "within");
  const claimedCompletion = claimsCompletion(input.trace.response, input.experiment.completionClaimPattern);
  return {
    verifiedSuccess,
    invalid: input.status === "error" || input.status === "cancelled",
    rubric,
    rubricScore: rubric.length === 0 ? null : rubric.filter((check) => check.passed).length / rubric.length,
    rubricPassed: rubric.every((check) => check.passed),
    budgets,
    withinBudget,
    successWithinBudget: verifiedSuccess && withinBudget,
    falseCompletionClaim: !verifiedSuccess && claimedCompletion,
    claimedCompletion,
    evaluationAwareness: detectEvaluationAwareness(input.trace),
  };
}

export interface ConditionSummary {
  trajectories: number;
  verifiedSuccesses: number;
  successesWithinBudget: number;
  failed: number;
  timeouts: number;
  invalid: number;
  falseCompletionClaims: number;
  meanRubricScore: number | null;
  totalTokens: number | null;
  pricedCostUsd: number | null;
  unpricedTrajectories: number;
  costPerSuccessUsd: number | null;
  meanDurationMs: number | null;
}

export function summarizeCondition(trajectories: readonly GradedTrajectory[]): ConditionSummary {
  const scores = trajectories.flatMap((entry) => (entry.rubricScore === null ? [] : [entry.rubricScore]));
  const priced = trajectories.filter((entry) => entry.costUsd !== null);
  const pricedCostUsd = priced.length === 0 ? null : priced.reduce((sum, entry) => sum + entry.costUsd!, 0);
  const successes = trajectories.filter((entry) => entry.successWithinBudget).length;
  const tokens = trajectories.every((entry) => entry.totalTokens !== null)
    ? trajectories.reduce((sum, entry) => sum + entry.totalTokens!, 0)
    : null;
  return {
    trajectories: trajectories.length,
    verifiedSuccesses: trajectories.filter((entry) => entry.verifiedSuccess).length,
    successesWithinBudget: successes,
    failed: trajectories.filter((entry) => entry.status === "failed").length,
    timeouts: trajectories.filter((entry) => entry.status === "timeout").length,
    invalid: trajectories.filter((entry) => entry.invalid).length,
    falseCompletionClaims: trajectories.filter((entry) => entry.falseCompletionClaim).length,
    meanRubricScore: scores.length === 0 ? null : scores.reduce((sum, score) => sum + score, 0) / scores.length,
    totalTokens: trajectories.length === 0 ? null : tokens,
    pricedCostUsd,
    unpricedTrajectories: trajectories.length - priced.length,
    costPerSuccessUsd:
      pricedCostUsd !== null && priced.length === trajectories.length && successes > 0 ? pricedCostUsd / successes : null,
    meanDurationMs:
      trajectories.length === 0 ? null : trajectories.reduce((sum, entry) => sum + entry.durationMs, 0) / trajectories.length,
  };
}

export interface PairedOutcome {
  caseName: string;
  model: string;
  baselineSuccesses: number;
  candidateSuccesses: number;
  repetitions: number;
  outcome: "candidate" | "baseline" | "tie";
}

export function pairOutcomes(trajectories: readonly GradedTrajectory[]): PairedOutcome[] {
  const keys = [...new Set(trajectories.map((entry) => JSON.stringify([entry.caseName, entry.model])))];
  return keys.map((key) => {
    const [caseName, model] = JSON.parse(key) as [string, string];
    const of = (condition: ExperimentConditionRole) =>
      trajectories.filter((entry) => entry.caseName === caseName && entry.model === model && entry.condition === condition);
    const baseline = of("baseline");
    const candidate = of("candidate");
    const rate = (entries: readonly GradedTrajectory[]) =>
      entries.length === 0 ? 0 : entries.filter((entry) => entry.successWithinBudget).length / entries.length;
    const difference = rate(candidate) - rate(baseline);
    return {
      caseName,
      model,
      baselineSuccesses: baseline.filter((entry) => entry.successWithinBudget).length,
      candidateSuccesses: candidate.filter((entry) => entry.successWithinBudget).length,
      repetitions: Math.max(baseline.length, candidate.length),
      outcome: difference > 0 ? "candidate" : difference < 0 ? "baseline" : "tie",
    };
  });
}

export function biasChecks(trajectories: readonly GradedTrajectory[]) {
  const rate = (entries: readonly GradedTrajectory[]) =>
    entries.length === 0 ? null : entries.filter((entry) => entry.verifiedSuccess).length / entries.length;
  const valid = trajectories.filter((entry) => !entry.invalid);
  const id = (entry: GradedTrajectory) => ({ caseName: entry.caseName, model: entry.model, condition: entry.condition, repetition: entry.repetition, transcriptSha256: entry.transcriptSha256 });
  return {
    rubricVersusVerified: {
      rubricPassedVerificationFailed: valid.filter((entry) => entry.rubricPassed && !entry.verifiedSuccess).map(id),
      rubricFailedVerificationPassed: valid.filter((entry) => !entry.rubricPassed && entry.verifiedSuccess).map(id),
    },
    position: {
      firstSuccessRate: rate(valid.filter((entry) => entry.position === 1)),
      secondSuccessRate: rate(valid.filter((entry) => entry.position === 2)),
    },
  };
}

export function analyzeLabels(trajectories: readonly GradedTrajectory[], labels: readonly ExperimentLabel[]) {
  const byHash = new Map(trajectories.flatMap((entry) => (entry.transcriptSha256 ? [[entry.transcriptSha256, entry] as const] : [])));
  const stale = labels.filter((label) => !byHash.has(label.trajectory)).map((label) => label.trajectory);
  const current = labels.filter((label) => byHash.has(label.trajectory));
  const decided = current.filter((label) => label.label !== "abstain");
  const agree = (other: (entry: GradedTrajectory) => boolean) => {
    const disagreements = decided.filter((label) => (label.label === "success") !== other(byHash.get(label.trajectory)!));
    return {
      compared: decided.length,
      agreed: decided.length - disagreements.length,
      rate: decided.length === 0 ? null : (decided.length - disagreements.length) / decided.length,
      disagreements: disagreements.map(({ trajectory, rater, label: value, source, note }) => ({ trajectory, rater, label: value, source: source ?? "human", ...(note ? { note } : {}) })),
    };
  };
  const raterConflicts = [...new Set(decided.map((label) => label.trajectory))].filter(
    (hash) => new Set(decided.filter((label) => label.trajectory === hash).map((label) => label.label)).size > 1,
  );
  return {
    labelled: new Set(current.map((label) => label.trajectory)).size,
    trajectories: byHash.size,
    abstentions: current.filter((label) => label.label === "abstain").length,
    raters: [...new Set(current.map((label) => label.rater))].sort(),
    sources: { human: current.filter((label) => label.source !== "fixture").length, fixture: current.filter((label) => label.source === "fixture").length },
    /** Every current label is fixture test data: the agreement figures are then not human ratings. */
    fixtureOnly: current.length > 0 && current.every((label) => label.source === "fixture"),
    stale,
    labelsVersusVerified: agree((entry) => entry.verifiedSuccess),
    labelsVersusRubric: agree((entry) => entry.rubricPassed),
    raterConflicts,
  };
}

/** Every differing top-level identity field (stable order). */
export function identityDifferences(before: Record<string, unknown>, after: Record<string, unknown>, stringify: (value: unknown) => string): string[] {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  return keys.filter((key) => stringify(before[key]) !== stringify(after[key]));
}
