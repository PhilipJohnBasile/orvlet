// Run with: pnpm exec tsx --test packages/shared/test/evaluation-experiments.row1503.test.ts
// Pure grading, leakage and label rules of prompt experiments (specs/trace-evaluation-experiments.md).
import assert from "node:assert/strict";
import test from "node:test";
import {
  canonicalJson,
  checkExperimentLeakage,
  literalPatternTokens,
  parseEvaluationExperiment,
  type EvaluationExperiment,
} from "../src/evaluation-experiments.js";
import {
  analyzeLabels,
  checkBudgets,
  gradeRubric,
  gradeTrajectory,
  pairOutcomes,
  parseTrajectory,
  summarizeCondition,
  type GradedTrajectory,
} from "../src/evaluation-experiment-grading.js";
import type { EvaluationCase } from "../src/evaluations.js";

const base = {
  name: "exp",
  heldOut: ["a"],
  baseline: { id: "base" },
  candidate: { id: "cand", template: "Think first.\n{{prompt}}" },
  models: [{ id: "local/model" }],
};

test("the experiment schema refuses overlaps, judges and bad templates", () => {
  assert.ok("experiment" in parseEvaluationExperiment(base));
  const overlap = parseEvaluationExperiment({ ...base, tuning: ["a"] });
  assert.ok("error" in overlap && /both held out and a tuning case/u.test(overlap.error));
  const judge = parseEvaluationExperiment({ ...base, judge: "model" });
  assert.ok("error" in judge && /Model judging is not supported/u.test(judge.error));
  const template = parseEvaluationExperiment({ ...base, candidate: { id: "c", template: "no placeholder" } });
  assert.ok("error" in template && /exactly once/u.test(template.error));
  const same = parseEvaluationExperiment({ ...base, candidate: { id: "base" } });
  assert.ok("error" in same);
  const exclusion = parseEvaluationExperiment({ ...base, exclude: [{ case: "b", reason: "contamination" }] });
  assert.ok("error" in exclusion && /not held out/u.test(exclusion.error));
});

const heldOut: EvaluationCase[] = [
  { name: "a", prompt: "Compute the answer and write it to out.txt.", assertions: [{ type: "fileContains", path: "out.txt", pattern: "^\\s*0*204\\s*$" }] },
  { name: "b", prompt: "Say hi", assertions: [{ type: "fileContains", path: "x", text: "secret-value" }] },
];

test("leakage: tuning twins, answer-bearing conditions and pattern literals refuse", () => {
  const experiment = parseEvaluationExperiment({ ...base, heldOut: ["a", "b"], tuning: ["t"], candidate: { id: "c", instructions: "Remember secret-value and 204." } });
  assert.ok("experiment" in experiment);
  const leakage = checkExperimentLeakage({
    experiment: experiment.experiment,
    heldOut,
    tuning: [{ name: "t", prompt: "  say   HI ", assertions: [{ type: "fileUnchanged", path: "x" }] }],
  });
  assert.equal(leakage.errors.length, 3);
  assert.match(leakage.errors.join("\n"), /same prompt as the tuning case/u);
  assert.match(leakage.errors.join("\n"), /expected text of the held-out case “b”/u);
  assert.match(leakage.errors.join("\n"), /“204”, a literal of an expected pattern of “a”/u);
  assert.deepEqual(literalPatternTokens("^\\s*0*204\\s*$"), ["204"]);
  assert.equal(leakage.warnings.length, 0);
});

const lines = (...events: unknown[]) => events.map((event) => JSON.stringify(event));

test("trajectory parsing keeps order, separates subagents and counts tool errors", () => {
  const trace = parseTrajectory([
    ...lines(
      { type: "tool.updated", payload: { kind: "scheduled", toolCallId: "1", toolName: "Read" } },
      { type: "tool.updated", payload: { kind: "scheduled", toolCallId: "1", toolName: "Read" } },
      { type: "tool.updated", payload: { kind: "result", toolCallId: "1", result: { isError: true }, duration: 1 } },
      { type: "tool.updated", payload: { kind: "scheduled", toolCallId: "2", toolName: "Bash", source: "subagent" } },
      { type: "tool.updated", payload: { kind: "scheduled", toolCallId: "3", toolName: "Edit" } },
      { type: "tool.updated", payload: { kind: "error", toolCallId: "3", error: { type: "x", message: "y" } } },
      { type: "result", response: "Finished." },
    ),
    "not json",
  ]);
  assert.deepEqual(trace.toolCalls, ["Read", "Edit"]);
  assert.equal(trace.subagentToolCalls, 1);
  assert.equal(trace.toolErrors, 2);
  assert.equal(trace.response, "Finished.");
  const rubric = gradeRubric(trace, [
    { id: "order", type: "toolOrder", tools: ["Read", "Edit"] },
    { id: "reverse", type: "toolOrder", tools: ["Edit", "Read"] },
    { id: "no-bash", type: "toolForbidden", tool: "Bash" },
    { id: "errors", type: "maxToolErrors", max: 1 },
  ]);
  assert.deepEqual(rubric.map((check) => check.passed), [true, false, true, false]);
});

test("budgets: unknown values are not within budget; false completion claims need a failed verification", () => {
  const budgets = checkBudgets({ maxCostUsd: 1, maxTotalTokens: 10 }, { totalTokens: 20, costUsd: null, durationMs: 1, toolCalls: 0 });
  assert.deepEqual(budgets.map((entry) => entry.result), ["over", "unknown"]);
  const trace = parseTrajectory(lines({ type: "result", response: "All done." }));
  const failed = gradeTrajectory({ experiment: {}, trace, status: "failed", totalTokens: 1, costUsd: null, durationMs: 1 });
  assert.equal(failed.falseCompletionClaim, true);
  const passed = gradeTrajectory({ experiment: { budgets: { maxCostUsd: 1 } }, trace, status: "passed", totalTokens: 1, costUsd: null, durationMs: 1 });
  assert.equal(passed.falseCompletionClaim, false);
  assert.equal(passed.successWithinBudget, false, "an unpriced run cannot prove a cost budget");
  assert.equal(gradeTrajectory({ experiment: {}, trace, status: "error", totalTokens: null, costUsd: null, durationMs: 1 }).invalid, true);
});

function trajectory(overrides: Partial<GradedTrajectory>): GradedTrajectory {
  return {
    caseName: "a", model: "m", condition: "baseline", repetition: 1, position: 1, status: "passed", verifiedSuccess: true,
    invalid: false, rubric: [], rubricScore: null, rubricPassed: true, budgets: [], withinBudget: true, successWithinBudget: true,
    falseCompletionClaim: false, toolCalls: [], toolErrors: 0, subagentToolCalls: 0, response: null, inputTokens: 1, outputTokens: 1,
    totalTokens: 2, costUsd: 0.5, durationMs: 10, transcriptSha256: null, transcript: null, sessionId: null, assertions: [],
    ...overrides,
  };
}

test("summaries keep invalid runs apart, report cost per success only when fully priced, and pair cases", () => {
  const entries = [
    trajectory({ transcriptSha256: "a".repeat(64) }),
    trajectory({ condition: "candidate", status: "failed", verifiedSuccess: false, successWithinBudget: false, costUsd: null, transcriptSha256: "b".repeat(64) }),
    trajectory({ caseName: "b", status: "error", verifiedSuccess: false, successWithinBudget: false, invalid: true }),
    trajectory({ caseName: "b", condition: "candidate" }),
  ];
  const baseline = summarizeCondition(entries.filter((entry) => entry.condition === "baseline"));
  assert.equal(baseline.invalid, 1);
  assert.equal(baseline.costPerSuccessUsd, 1);
  const candidate = summarizeCondition(entries.filter((entry) => entry.condition === "candidate"));
  assert.equal(candidate.unpricedTrajectories, 1);
  assert.equal(candidate.costPerSuccessUsd, null);
  assert.deepEqual(pairOutcomes(entries).map((entry) => entry.outcome), ["baseline", "candidate"]);
  const labels = analyzeLabels(entries, [
    { trajectory: "a".repeat(64), label: "success", rater: "x" },
    { trajectory: "a".repeat(64), label: "failure", rater: "y" },
    { trajectory: "b".repeat(64), label: "failure", rater: "x" },
  ]);
  assert.deepEqual(labels.raterConflicts, ["a".repeat(64)]);
  assert.equal(labels.labelsVersusVerified.compared, 3);
  assert.equal(labels.labelsVersusVerified.agreed, 2);
});

test("canonical JSON ignores key order", () => {
  assert.equal(canonicalJson({ b: 1, a: [{ d: 2, c: undefined }] }), canonicalJson({ a: [{ d: 2 }], b: 1 }));
  const experiment: EvaluationExperiment = base as EvaluationExperiment;
  assert.equal(canonicalJson(experiment), canonicalJson({ ...experiment }));
});
