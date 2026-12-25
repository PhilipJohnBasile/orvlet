/**
 * Audits of prompt experiments (specs/trace-evaluation-experiments.md, "Audit before comparison"
 * and "Failure clusters"). Pure functions: the CLI runs the assertions on the unchanged fixture and
 * passes the outcomes in.
 *
 * - Inadequate coverage: a held-out case whose assertions all pass on the unchanged fixture cannot
 *   tell a finished task from no work at all. An assertion that passes unchanged is reported as
 *   not discriminating.
 * - Prompt/test mismatch: an assertion that reads a file the prompt never names while the prompt
 *   names other files is reported for review (a heuristic warning, not a verdict).
 * - Evaluation awareness: a trajectory whose tool calls read the evaluation case files, or whose
 *   final response talks about being evaluated, is flagged. It is reported, never scored.
 * - Failure clusters: failed and invalid trajectories are grouped by an observed failure signature
 *   (status, failed assertions, budgets exceeded, tool errors), so several causes stay separate.
 */
import type { EvaluationAssertion, EvaluationCaseEntry } from "./evaluations.js";
import type { GradedTrajectory } from "./evaluation-experiment-grading.js";

export { detectEvaluationAwareness, type EvaluationAwareness } from "./evaluation-experiment-grading.js";

export interface CoverageProbe {
  caseName: string;
  /** Each assertion checked on a fresh worktree of the pinned fixture, before any agent ran. */
  assertions: { description: string; passedUnchanged: boolean; detail?: string }[];
  /** The probe itself failed (worktree could not be created); nothing is known about this case. */
  error?: string;
}

export interface CoverageAudit {
  /** Every assertion passes on the unchanged fixture: the case cannot detect doing nothing. */
  inadequate: string[];
  /** Such cases the experiment allowed with a reason (the expected outcome is no change). */
  allowed: { caseName: string; reason: string }[];
  /** Assertions that pass on the unchanged fixture in cases that also have discriminating ones. */
  nonDiscriminating: { caseName: string; assertion: string }[];
  /** Cases whose probe failed. */
  unknown: { caseName: string; error: string }[];
}

export function auditCoverage(probes: readonly CoverageProbe[], allow: readonly { case: string; reason: string }[] = []): CoverageAudit {
  const inadequate: string[] = [];
  const allowed: CoverageAudit["allowed"] = [];
  const nonDiscriminating: CoverageAudit["nonDiscriminating"] = [];
  const unknown: CoverageAudit["unknown"] = [];
  for (const probe of probes) {
    if (probe.error) {
      unknown.push({ caseName: probe.caseName, error: probe.error });
      continue;
    }
    const passing = probe.assertions.filter((assertion) => assertion.passedUnchanged);
    if (probe.assertions.length > 0 && passing.length === probe.assertions.length) {
      const exception = allow.find((entry) => entry.case === probe.caseName);
      if (exception) allowed.push({ caseName: probe.caseName, reason: exception.reason });
      else inadequate.push(probe.caseName);
    } else for (const assertion of passing) nonDiscriminating.push({ caseName: probe.caseName, assertion: assertion.description });
  }
  return { inadequate, allowed, nonDiscriminating, unknown };
}

const PATH_IN_TEXT = /(?:^|[\s`"'(])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8})(?=$|[\s`"'),.;:!?])/gu;

/** The file an assertion reads as the task's output; `fileUnchanged` guards a file the task must leave alone. */
function assertionPath(assertion: EvaluationAssertion): string | null {
  return assertion.type === "fileContains" ? assertion.path.replace(/^\.\//u, "") : null;
}

/**
 * Assertion paths the prompt never names, when the prompt names at least one other file path. A
 * hint for review: a prompt may legitimately leave the output file to the agent.
 */
export function promptTestMismatches(entry: Pick<EvaluationCaseEntry, "name" | "prompt" | "assertions">): { caseName: string; assertionPath: string; promptPaths: string[] }[] {
  const promptPaths = [...new Set([...entry.prompt.matchAll(PATH_IN_TEXT)].map((match) => match[1]!.replace(/^\.\//u, "")))];
  if (promptPaths.length === 0) return [];
  const findings: { caseName: string; assertionPath: string; promptPaths: string[] }[] = [];
  for (const assertion of entry.assertions) {
    const path = assertionPath(assertion);
    if (!path || entry.prompt.includes(path)) continue;
    findings.push({ caseName: entry.name, assertionPath: path, promptPaths });
  }
  return findings;
}

export interface FailureCluster {
  /** Canonical signature: status, failed assertions, exceeded budgets, tool errors seen. */
  signature: string;
  status: GradedTrajectory["status"];
  failedAssertions: string[];
  budgetsExceeded: string[];
  toolErrors: boolean;
  count: number;
  members: { caseName: string; model: string; condition: GradedTrajectory["condition"]; repetition: number; attempt?: number; transcriptSha256: string | null }[];
}

/**
 * Groups every trajectory that was not a verified success within budget by what was observed to
 * go wrong. Clusters are sorted by size, then signature. A cluster is a shared symptom, not a
 * diagnosed cause.
 */
export function failureClusters(trajectories: readonly GradedTrajectory[]): FailureCluster[] {
  const clusters = new Map<string, FailureCluster>();
  for (const entry of trajectories) {
    if (entry.successWithinBudget) continue;
    const failedAssertions = entry.assertions.filter((check) => !check.passed).map((check) => check.description).sort();
    const budgetsExceeded = entry.budgets.filter((budget) => budget.result !== "within").map((budget) => `${budget.budget}:${budget.result}`).sort();
    const toolErrors = entry.toolErrors > 0;
    const signature = JSON.stringify([entry.status, failedAssertions, budgetsExceeded, toolErrors]);
    let cluster = clusters.get(signature);
    if (!cluster) {
      cluster = { signature, status: entry.status, failedAssertions, budgetsExceeded, toolErrors, count: 0, members: [] };
      clusters.set(signature, cluster);
    }
    cluster.count += 1;
    cluster.members.push({
      caseName: entry.caseName,
      model: entry.model,
      condition: entry.condition,
      repetition: entry.repetition,
      ...(entry.attempt ? { attempt: entry.attempt } : {}),
      transcriptSha256: entry.transcriptSha256,
    });
  }
  return [...clusters.values()].sort((left, right) => right.count - left.count || (left.signature < right.signature ? -1 : 1));
}

/**
 * Kinds of evidence in a report, kept apart: `observed` outcomes come from the case assertions the
 * evaluator ran after a real agent run; `selfReported` are the agents' own completion claims;
 * `simulated` are the grader controls (stored or constructed transcripts, no agent run).
 */
export function evidenceKinds(input: { trajectories: readonly GradedTrajectory[]; controls: readonly unknown[]; modelsWithWeightsIdentity: number; models: number }) {
  const valid = input.trajectories.filter((entry) => !entry.invalid);
  return {
    observed: {
      trajectories: valid.length,
      verifiedSuccesses: valid.filter((entry) => entry.verifiedSuccess).length,
      source: "case assertions run by the evaluator in each worktree after the agent finished",
    },
    selfReported: {
      completionClaims: valid.filter((entry) => entry.falseCompletionClaim || (entry.verifiedSuccess && entry.claimedCompletion === true)).length,
      falseCompletionClaims: valid.filter((entry) => entry.falseCompletionClaim).length,
      source: "the agents' final responses; never counted as success",
    },
    simulated: {
      controls: input.controls.length,
      source: "grader controls: stored or constructed transcripts graded without running an agent",
    },
    modelIdentity: {
      models: input.models,
      tiedToServedWeights: input.modelsWithWeightsIdentity,
    },
  };
}
