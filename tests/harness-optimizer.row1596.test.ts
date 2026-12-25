// Run with: pnpm exec tsx --test tests/harness-optimizer.row1596.test.ts
// Harness²-pattern optimizer gates (row 1596, specs/predictive-router-and-harness-rows1594-1596.md).
// Fake evaluator only; nothing is promoted or written by these tests.
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildHarnessCandidateFromTraces,
  harnessPromotionGate,
  harnessRunTraceSchema,
  harnessTaskSetProblem,
  parentPopulationCache,
  runHarnessEvolutionRound,
  type HarnessEvaluation,
  type HarnessRunTrace,
} from "../packages/shared/src/harness-optimizer.ts";

const sets = { practice: ["p1", "p2", "p3"], exam: ["e1", "e2"] };
const evaluation = (success: number, evaluatedTasks = 3): HarnessEvaluation => ({
  success,
  meanLatencyMs: 100,
  meanCostUsd: 0.01,
  evaluatedTasks,
});

test("Practice and Exam sets must be disjoint and repeat-free", () => {
  assert.equal(harnessTaskSetProblem(sets), null);
  assert.equal(harnessTaskSetProblem({ practice: ["p1"], exam: ["p1"] }), "overlap");
  assert.equal(harnessTaskSetProblem({ practice: ["p1", "p1"], exam: ["e1"] }), "duplicate");
});

test("an evolution round sees Practice tasks only and caches the best parents in order", async () => {
  const seen: string[][] = [];
  const scores: Record<string, number> = { a: 0.5, b: 0.9, c: 0.9 };
  const round = await runHarnessEvolutionRound({
    sets,
    candidates: [
      { id: "a", version: "v1" },
      { id: "b", version: "v2" },
      { id: "c", version: "v3" },
    ],
    evaluateOnPractice: async (candidate, tasks) => {
      seen.push([...tasks]);
      return evaluation(scores[candidate.id]!);
    },
    parentCapacity: 2,
  });
  assert.ok(
    seen.every((tasks) => tasks.join() === "p1,p2,p3"),
    "Exam ids never reach the evaluator",
  );
  assert.deepEqual(
    round.parents.map((entry) => entry.candidate.id),
    ["b", "c"],
    "ties break deterministically",
  );
  await assert.rejects(
    runHarnessEvolutionRound({
      sets: { practice: ["p1"], exam: ["p1"] },
      candidates: [],
      evaluateOnPractice: async () => evaluation(1),
    }),
    /overlap/u,
  );
});

test("the Parent Population Cache is bounded and deterministic", () => {
  const scored = ["x", "y", "z"].map((id, index) => ({
    candidate: { id, version: "v1" },
    practice: evaluation(1 - index * 0.1),
  }));
  assert.deepEqual(
    parentPopulationCache(scored, 2).map((entry) => entry.candidate.id),
    ["x", "y"],
  );
  assert.equal(
    parentPopulationCache(scored, 0).length,
    1,
    "capacity clamps to at least one parent",
  );
});

test("promotion needs full Exam evidence, no regression, budgets, a diff and review", () => {
  const candidate = { id: "b", version: "v2", diff: "--- a\n+++ b\n" };
  const base = {
    candidate,
    sets,
    candidateExam: evaluation(0.9, 2),
    incumbentExam: evaluation(0.8, 2),
    reviewed: true,
  };
  assert.equal(harnessPromotionGate(base).decision, "promote");
  assert.equal(harnessPromotionGate({ ...base, candidateExam: undefined }).decision, "needs-exam");
  assert.equal(
    harnessPromotionGate({ ...base, candidateExam: evaluation(0.9, 1) }).decision,
    "reject",
    "partial Exam coverage",
  );
  assert.equal(
    harnessPromotionGate({ ...base, candidateExam: evaluation(0.7, 2) }).decision,
    "reject",
    "regression",
  );
  assert.equal(
    harnessPromotionGate({ ...base, candidateExam: evaluation(0.78, 2), maxRegression: 0.05 })
      .decision,
    "promote",
    "within the stated epsilon",
  );
  assert.equal(
    harnessPromotionGate({ ...base, maxMeanLatencyMs: 50 }).decision,
    "reject",
    "latency budget",
  );
  assert.equal(
    harnessPromotionGate({ ...base, candidate: { id: "b", version: "v2" } }).decision,
    "reject",
    "no diff",
  );
  assert.equal(
    harnessPromotionGate({ ...base, reviewed: false }).decision,
    "reject",
    "no explicit review",
  );
  const verdict = harnessPromotionGate({ ...base, reviewed: false });
  assert.ok(
    verdict.reasons.some((reason) => reason.includes("review")),
    "refusals name what is missing",
  );
});

const currentText = "# Skill\n\nDo the task carefully.\n";
const practiceTrace = (overrides: Partial<HarnessRunTrace>): HarnessRunTrace =>
  harnessRunTraceSchema.parse({
    id: "trace-1",
    taskId: "p1",
    split: "practice",
    outcome: "fail",
    failureKind: "tool-error",
    ...overrides,
  });

test("the same traces produce an identical candidate diff in any input order", () => {
  const traces = [
    practiceTrace({ id: "trace-b", taskId: "p2", failureKind: "timeout" }),
    practiceTrace({ id: "trace-a", taskId: "p1", failureKind: "tool-error" }),
    practiceTrace({ id: "trace-c", taskId: "p3", outcome: "pass", failureKind: undefined }),
  ];
  const first = buildHarnessCandidateFromTraces({ traces, currentText });
  const again = buildHarnessCandidateFromTraces({ traces, currentText });
  const shuffled = buildHarnessCandidateFromTraces({
    traces: [traces[2]!, traces[0]!, traces[1]!],
    currentText,
  });
  assert.deepEqual(again, first);
  assert.deepEqual(shuffled, first);
  assert.deepEqual(
    first.hunks.map((hunk) => hunk.failureKind),
    ["timeout", "tool-error"],
  );
});

test("a failing Practice trace produces a hunk citing that trace id", () => {
  const candidate = buildHarnessCandidateFromTraces({
    traces: [practiceTrace({ id: "trace-fail-42", failureKind: "missing-verification" })],
    currentText,
  });
  assert.equal(candidate.hunks.length, 1);
  assert.deepEqual(candidate.hunks[0]!.traceIds, ["trace-fail-42"]);
  assert.deepEqual(candidate.review.hunks[0]!.traceIds, ["trace-fail-42"]);
  assert.ok(candidate.review.hunks[0]!.rationale.includes("missing-verification"));
  assert.ok(candidate.diff.includes(`+${candidate.hunks[0]!.addedLines[0]}`));
  assert.ok(candidate.candidateText.startsWith(currentText));
  assert.ok(candidate.candidateText.includes(candidate.hunks[0]!.addedLines[0]!));
  // The proposed diff is only an input to the existing gate; it promotes nothing alone.
  assert.equal(
    harnessPromotionGate({
      candidate: { id: "c1", version: "v2", diff: candidate.diff },
      sets,
      reviewed: false,
    }).decision,
    "needs-exam",
  );
});

test("empty traces and passing traces produce an empty candidate", () => {
  const empty = buildHarnessCandidateFromTraces({ traces: [], currentText });
  assert.deepEqual(empty.hunks, []);
  assert.equal(empty.diff, "");
  assert.equal(empty.candidateText, currentText);
  assert.deepEqual(empty.review.hunks, []);
  const passing = buildHarnessCandidateFromTraces({
    traces: [practiceTrace({ outcome: "pass", failureKind: undefined })],
    currentText,
  });
  assert.deepEqual(passing.hunks, []);
  assert.equal(passing.candidateText, currentText);
});

test("Exam traces are never cited and never produce a hunk", () => {
  const examOnly = buildHarnessCandidateFromTraces({
    traces: [
      practiceTrace({
        id: "exam-secret-1",
        taskId: "e1",
        split: "exam",
        failureKind: "exam-only-kind",
      }),
    ],
    currentText,
  });
  assert.deepEqual(examOnly.hunks, []);
  assert.equal(examOnly.candidateText, currentText);
  assert.equal(examOnly.review.examTracesExcluded, 1);
  assert.ok(!JSON.stringify(examOnly).includes("exam-secret-1"));
  assert.ok(!JSON.stringify(examOnly).includes("exam-only-kind"));

  const mixed = buildHarnessCandidateFromTraces({
    traces: [
      practiceTrace({ id: "practice-1", failureKind: "timeout" }),
      practiceTrace({
        id: "exam-secret-2",
        taskId: "e2",
        split: "exam",
        failureKind: "timeout",
      }),
      // Mislabeled split: the task set still excludes an Exam task id.
      practiceTrace({ id: "exam-secret-3", taskId: "e1", failureKind: "timeout" }),
    ],
    currentText,
    sets,
  });
  assert.deepEqual(
    mixed.hunks.flatMap((hunk) => hunk.traceIds),
    ["practice-1"],
  );
  assert.equal(mixed.review.examTracesExcluded, 2);
  assert.ok(!JSON.stringify(mixed).includes("exam-secret"));
});
