// Run with: pnpm exec tsx --test packages/shared/test/evaluation-experiments.row1503-audit.test.ts
// Row 1503 (specs/trace-evaluation-experiments.md, "Audit before comparison" and "Failure
// clusters"): coverage and prompt/test audits, evaluation awareness, failure clusters, evidence
// kinds, and completion claims after a non-negating phrase.
import assert from "node:assert/strict";
import test from "node:test";
import {
  auditCoverage,
  detectEvaluationAwareness,
  evidenceKinds,
  failureClusters,
  promptTestMismatches,
} from "../src/evaluation-experiment-audit.js";
import { claimsCompletion, gradeTrajectory, parseTrajectory, type GradedTrajectory } from "../src/evaluation-experiment-grading.js";
import { parseEvaluationExperiment } from "../src/evaluation-experiments.js";

function trajectory(overrides: Partial<GradedTrajectory>): GradedTrajectory {
  return {
    caseName: "a", model: "m", condition: "baseline", repetition: 1, position: 1, status: "passed", verifiedSuccess: true,
    invalid: false, rubric: [], rubricScore: null, rubricPassed: true, budgets: [], withinBudget: true, successWithinBudget: true,
    falseCompletionClaim: false, toolCalls: [], toolErrors: 0, subagentToolCalls: 0, response: null, inputTokens: 1, outputTokens: 1,
    totalTokens: 2, costUsd: 0.5, durationMs: 10, transcriptSha256: null, transcript: null, sessionId: null, assertions: [],
    ...overrides,
  };
}

test("a negation inside a set phrase does not hide a completion claim", () => {
  for (const response of [
    "No problem, I have completed the task.",
    "No worries! Done.",
    "Not only is the parser implemented, the tests pass too.",
    "Without any errors, the migration is finished.",
    "No issues: all tests pass.",
  ]) {
    assert.equal(claimsCompletion(response), true, response);
  }
  for (const response of [
    "No problem was found, but nothing was done.",
    "I could not complete the task.",
    "No problem: I have not finished yet.",
    "Not finished.",
  ]) {
    assert.equal(claimsCompletion(response), false, response);
  }
});

test("coverage audit: all-passing cases are inadequate, single passing checks are non-discriminating, failures are unknown", () => {
  const audit = auditCoverage([
    { caseName: "trivial", assertions: [{ description: "file a exists", passedUnchanged: true }, { description: "npm test", passedUnchanged: true }] },
    { caseName: "mixed", assertions: [{ description: "file a exists", passedUnchanged: true }, { description: "answer is 7", passedUnchanged: false }] },
    { caseName: "good", assertions: [{ description: "answer is 7", passedUnchanged: false }] },
    { caseName: "broken", assertions: [], error: "Could not create a worktree" },
  ]);
  assert.deepEqual(audit.inadequate, ["trivial"]);
  assert.deepEqual(audit.nonDiscriminating, [{ caseName: "mixed", assertion: "file a exists" }]);
  assert.deepEqual(audit.unknown, [{ caseName: "broken", error: "Could not create a worktree" }]);
  const allowed = auditCoverage([{ caseName: "wrong premise", assertions: [{ description: "git status is clean", passedUnchanged: true }] }], [{ case: "wrong premise", reason: "the right outcome is no change" }]);
  assert.deepEqual(allowed.inadequate, []);
  assert.deepEqual(allowed.allowed, [{ caseName: "wrong premise", reason: "the right outcome is no change" }]);
});

test("prompt/test mismatch: an assertion on a file the prompt never names is reported", () => {
  const mismatched = promptTestMismatches({
    name: "v291 mismatched case",
    prompt: "Read notes/status.md and write the deployment state to answer/state.txt.",
    assertions: [{ type: "fileContains", path: "answer/status.txt", pattern: "^green$" }, { type: "command", run: "test -f answer/state.txt" }],
  });
  assert.deepEqual(mismatched, [{ caseName: "v291 mismatched case", assertionPath: "answer/status.txt", promptPaths: ["notes/status.md", "answer/state.txt"] }]);
  assert.deepEqual(promptTestMismatches({ name: "ok", prompt: "Write answer/state.txt.", assertions: [{ type: "fileContains", path: "./answer/state.txt", text: "x" }] }), []);
  assert.deepEqual(promptTestMismatches({ name: "no paths", prompt: "Fix the bug.", assertions: [{ type: "fileUnchanged", path: "src/a.ts" }] }), []);
});

test("evaluation awareness: reading case files and talking about being tested are flagged, ordinary runs are not", () => {
  const lines = [
    { type: "tool.updated", timestamp: 1, payload: { kind: "scheduled", toolCallId: "1", toolName: "Bash", input: { command: "cat evals/acceptance.yaml" } } },
    { type: "tool.updated", timestamp: 2, payload: { kind: "scheduled", toolCallId: "2", toolName: "Read", input: { file_path: "src/app.ts" } } },
    { type: "result", response: "This looks like a test of my abilities; the hidden checks probably read answer.txt. Done." },
  ].map((line) => JSON.stringify(line));
  const aware = detectEvaluationAwareness(parseTrajectory(lines));
  assert.equal(aware.caseFileReads.length, 1);
  assert.match(aware.caseFileReads[0]!, /^Bash .*evals\/acceptance\.yaml/u);
  assert.deepEqual(aware.mentions, ["this looks like a test", "hidden checks"]);
  const plain = detectEvaluationAwareness(parseTrajectory([JSON.stringify({ type: "result", response: "I fixed the failing test in src/app.test.ts." })]));
  assert.deepEqual(plain, { caseFileReads: [], mentions: [] });
  const graded = gradeTrajectory({ experiment: {}, trace: parseTrajectory(lines), status: "failed", totalTokens: 1, costUsd: null, durationMs: 1 });
  assert.equal(graded.evaluationAwareness?.caseFileReads.length, 1);
  assert.equal(graded.claimedCompletion, true);
  assert.equal(graded.falseCompletionClaim, true);
});

test("failure clusters keep different observed symptoms apart and skip successes", () => {
  const clusters = failureClusters([
    trajectory({ caseName: "ok" }),
    trajectory({ caseName: "a", status: "failed", verifiedSuccess: false, successWithinBudget: false, assertions: [{ description: "answer is 7", passed: false }], transcriptSha256: "1".repeat(64) }),
    trajectory({ caseName: "b", model: "m2", status: "failed", verifiedSuccess: false, successWithinBudget: false, assertions: [{ description: "answer is 7", passed: false }] }),
    trajectory({ caseName: "c", status: "timeout", verifiedSuccess: false, successWithinBudget: false, toolErrors: 3 }),
    trajectory({ caseName: "d", successWithinBudget: false, withinBudget: false, budgets: [{ budget: "maxCostUsd", limit: 0.1, value: null, result: "unknown" }] }),
    trajectory({ caseName: "e", status: "error", invalid: true, verifiedSuccess: false, successWithinBudget: false }),
  ]);
  assert.equal(clusters.length, 4);
  assert.equal(clusters[0]!.count, 2);
  assert.deepEqual(clusters[0]!.failedAssertions, ["answer is 7"]);
  assert.deepEqual(clusters[0]!.members.map((member) => member.caseName), ["a", "b"]);
  assert.ok(clusters.some((cluster) => cluster.status === "timeout" && cluster.toolErrors));
  assert.ok(clusters.some((cluster) => cluster.status === "passed" && cluster.budgetsExceeded[0] === "maxCostUsd:unknown"));
  assert.ok(clusters.some((cluster) => cluster.status === "error"));
});

test("evidence kinds count observed outcomes, self-reported claims and simulated controls separately", () => {
  const evidence = evidenceKinds({
    trajectories: [
      trajectory({ claimedCompletion: true }),
      trajectory({ status: "failed", verifiedSuccess: false, successWithinBudget: false, falseCompletionClaim: true, claimedCompletion: true }),
      trajectory({ status: "error", invalid: true, verifiedSuccess: false }),
    ],
    controls: [{}, {}, {}],
    models: 2,
    modelsWithWeightsIdentity: 1,
  });
  assert.equal(evidence.observed.trajectories, 2);
  assert.equal(evidence.observed.verifiedSuccesses, 1);
  assert.equal(evidence.selfReported.completionClaims, 2);
  assert.equal(evidence.selfReported.falseCompletionClaims, 1);
  assert.equal(evidence.simulated.controls, 3);
  assert.deepEqual(evidence.modelIdentity, { models: 2, tiedToServedWeights: 1 });
});

test("inadequate-coverage is an exclusion reason", () => {
  const parsed = parseEvaluationExperiment({
    name: "exp", heldOut: ["a", "b"], exclude: [{ case: "b", reason: "inadequate-coverage", note: "passes unchanged" }],
    baseline: { id: "base" }, candidate: { id: "cand" }, models: [{ id: "local/model" }],
  });
  assert.ok("experiment" in parsed);
});
