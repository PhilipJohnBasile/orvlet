// Run with: pnpm exec tsx --test tests/harness-evolution-loop.row1596.test.ts
// Bounded Harness² evolution loop (row 1596, specs/predictive-router-and-harness-rows1594-1596.md).
// Fake evaluator and in-memory store only; nothing real is promoted or written.
import assert from "node:assert/strict";
import test from "node:test";
import {
  applyPromotedHarnessCandidate,
  harnessTextHash,
  mutateHarnessCandidate,
  rollbackHarnessCandidate,
  runHarnessEvolutionLoop,
  splitHarnessPracticeValidation,
  HARNESS_EVOLUTION_MAX_POPULATION,
  HARNESS_EVOLUTION_MAX_ROUNDS,
  type HarnessArtifactStore,
  type HarnessEvolvableCandidate,
} from "../packages/shared/src/harness-evolution.ts";
import {
  buildHarnessCandidateFromTraces,
  type HarnessEvaluation,
} from "../packages/shared/src/harness-optimizer.ts";

const sets = { practice: ["p1", "p2", "p3", "p4", "p5", "p6"], exam: ["e1", "e2"] };
const currentText = "# Skill\n\nDo the task carefully.\n";
const incumbent: HarnessEvolvableCandidate = {
  id: "incumbent",
  version: "v1",
  text: currentText,
  params: { maxRetries: 3, temperature: 0.7 },
};
const traceCandidate = buildHarnessCandidateFromTraces({
  traces: [
    { id: "t1", taskId: "p1", split: "practice", outcome: "fail", failureKind: "timeout" },
    { id: "t2", taskId: "p2", split: "practice", outcome: "fail", failureKind: "tool-error" },
    { id: "t3", taskId: "p3", split: "practice", outcome: "fail", failureKind: "missing-verification" },
    { id: "exam-1", taskId: "e1", split: "exam", outcome: "fail", failureKind: "exam-only" },
  ],
  currentText,
  sets,
});
const hunks = traceCandidate.hunks;

// Deterministic fake evaluator: more guidance lines and params near target score higher.
function fakeScore(candidate: HarnessEvolvableCandidate): number {
  const lines = candidate.text.split("\n").filter((line) => line.startsWith("- ")).length;
  const retries = candidate.params?.maxRetries ?? 3;
  return Math.min(1, 0.4 + lines * 0.1 + Math.max(0, 0.2 - Math.abs(retries - 3) * 0.05));
}
const evaluation = (candidate: HarnessEvolvableCandidate, tasks: readonly string[]): HarnessEvaluation => ({
  success: fakeScore(candidate),
  meanLatencyMs: 100,
  meanCostUsd: 0.01,
  evaluatedTasks: tasks.length,
});

test("mutation is seeded: same seed identical, different seed differs, hunks cited", () => {
  assert.ok(hunks.length >= 2, "trace hunks exist");
  assert.ok(!JSON.stringify(hunks).includes("exam-1"), "Exam trace never reaches a hunk");
  const first = mutateHarnessCandidate({ parent: incumbent, hunks, seed: 42, count: 4 });
  const again = mutateHarnessCandidate({ parent: incumbent, hunks, seed: 42, count: 4 });
  const other = mutateHarnessCandidate({ parent: incumbent, hunks, seed: 7, count: 4 });
  assert.deepEqual(again, first);
  assert.notDeepEqual(
    other.map((mutant) => mutant.mutation.paramDeltas),
    first.map((mutant) => mutant.mutation.paramDeltas),
    "the seed drives the variations",
  );
  for (const mutant of first) {
    assert.equal(mutant.candidate.parentId, "incumbent");
    for (const hunkId of mutant.mutation.appliedHunkIds) {
      assert.ok(hunks.some((hunk) => hunk.id === hunkId), "applied hunks come from trace hunks");
    }
    assert.ok(mutant.candidate.text.startsWith("# Skill"), "mutation only appends");
  }
});

test("validation split partitions Practice disjointly and never touches Exam", () => {
  const split = splitHarnessPracticeValidation({ sets, seed: 42 });
  const again = splitHarnessPracticeValidation({ sets, seed: 42 });
  assert.deepEqual(again, split, "seeded split is deterministic");
  assert.deepEqual([...split.train, ...split.validation].sort(), [...sets.practice].sort());
  assert.ok(split.train.every((task) => !split.validation.includes(task)), "disjoint");
  assert.ok(split.validation.length >= 1 && split.train.length >= 1);
  assert.ok(![...split.train, ...split.validation].some((task) => sets.exam.includes(task)));
  assert.throws(
    () => splitHarnessPracticeValidation({ sets: { practice: ["p1"], exam: ["p1"] }, seed: 1 }),
    /overlap/u,
  );
});

test("the loop is deterministic: same seed yields identical lineage and best candidate", async () => {
  const run = () =>
    runHarnessEvolutionLoop({
      sets,
      incumbent,
      hunks,
      seed: 42,
      maxRounds: 3,
      populationPerParent: 3,
      parentCapacity: 2,
      evaluate: async (candidate, tasks) => evaluation(candidate, tasks),
    });
  const first = await run();
  const second = await run();
  assert.deepEqual(second.lineage, first.lineage);
  assert.deepEqual(second.rounds, first.rounds);
  assert.equal(second.best?.candidate.id, first.best?.candidate.id);
  assert.ok(first.best, "a best candidate is emitted");
  assert.ok(first.lineage.length > 1, "lineage covers generated candidates");
  assert.equal(first.lineage[0]!.candidateId, "incumbent");
  assert.ok(
    first.lineage.slice(1).every((entry) => entry.parentId !== null && entry.seed !== null),
    "every generated candidate records its parent and seed",
  );
  assert.equal(first.promoted, false, "no Exam evaluator supplied: never auto-promotes");
  assert.equal(first.promotion, undefined);
  assert.ok(first.validation.best && first.validation.incumbent, "validation reported");
});

test("Exam is isolated: loop evaluator sees Practice/validation only, Exam port runs last", async () => {
  const seen: Array<{ split: string; tasks: string[] }> = [];
  const examSeen: string[][] = [];
  const result = await runHarnessEvolutionLoop({
    sets,
    incumbent,
    hunks,
    seed: 11,
    maxRounds: 2,
    evaluate: async (candidate, tasks, split) => {
      seen.push({ split, tasks: [...tasks] });
      return evaluation(candidate, tasks);
    },
    evaluateOnExam: async (candidate, tasks) => {
      examSeen.push([...tasks]);
      return evaluation(candidate, tasks);
    },
    reviewed: true,
  });
  assert.ok(seen.length > 0);
  for (const call of seen) {
    assert.ok(call.split === "practice" || call.split === "validation");
    assert.ok(
      call.tasks.every((task) => sets.practice.includes(task)),
      "Exam ids never reach generation or validation",
    );
  }
  assert.deepEqual(examSeen, [sets.exam, sets.exam], "Exam evaluated only for best + incumbent");
  assert.ok(result.promotion, "gate ran with caller-supplied Exam evidence");
  // Lineage and rounds were fully formed before any Exam call could influence them:
  // a rerun without the Exam port produces the identical lineage.
  const withoutExam = await runHarnessEvolutionLoop({
    sets,
    incumbent,
    hunks,
    seed: 11,
    maxRounds: 2,
    evaluate: async (candidate, tasks) => evaluation(candidate, tasks),
  });
  assert.deepEqual(withoutExam.lineage, result.lineage);
});

test("rounds and population are bounded and clamped, so the loop terminates", async () => {
  const result = await runHarnessEvolutionLoop({
    sets,
    incumbent,
    hunks,
    seed: 5,
    maxRounds: 999,
    populationPerParent: 999,
    evaluate: async (candidate, tasks) => evaluation(candidate, tasks),
  });
  assert.ok(result.rounds.length <= HARNESS_EVOLUTION_MAX_ROUNDS);
  for (const round of result.rounds) {
    assert.ok(round.populationIds.length <= HARNESS_EVOLUTION_MAX_POPULATION);
  }
});

test("no hunks and no params: loop stops with no new candidates and no best", async () => {
  const bare: HarnessEvolvableCandidate = { id: "bare", version: "v1", text: currentText };
  const result = await runHarnessEvolutionLoop({
    sets,
    incumbent: bare,
    hunks: [],
    seed: 1,
    evaluate: async (candidate, tasks) => evaluation(candidate, tasks),
  });
  assert.equal(result.best, null);
  assert.ok(result.stoppedReason === "no-candidates" || result.stoppedReason === "no-new-candidates");
  assert.equal(result.promoted, false);
});

function memoryStore(initial: string): HarnessArtifactStore & { text: string; writes: number } {
  return {
    text: initial,
    writes: 0,
    read() {
      return this.text;
    },
    write(text: string) {
      this.writes += 1;
      this.text = text;
    },
  };
}

test("gate refusal stops promotion and application; the store is never written", async () => {
  const store = memoryStore(currentText);
  const result = await runHarnessEvolutionLoop({
    sets,
    incumbent,
    hunks,
    seed: 42,
    maxRounds: 2,
    evaluate: async (candidate, tasks) => evaluation(candidate, tasks),
    evaluateOnExam: async (candidate, tasks) => evaluation(candidate, tasks),
    reviewed: false,
  });
  assert.ok(result.best);
  assert.equal(result.promotion?.decision, "reject");
  assert.equal(result.promoted, false);
  await assert.rejects(
    applyPromotedHarnessCandidate({
      store,
      candidate: result.best.candidate,
      verdict: result.promotion!,
    }),
    /Refusing to apply/u,
  );
  assert.equal(store.writes, 0);
  assert.equal(store.text, currentText);
});

test("apply then rollback restores the prior text byte-identically", async () => {
  const original = "# Skill\r\nTrailing spaces   \nÜnïcode ✓\nno trailing newline";
  const store = memoryStore(original);
  const result = await runHarnessEvolutionLoop({
    sets,
    incumbent: { ...incumbent, text: original },
    hunks,
    seed: 42,
    maxRounds: 2,
    evaluate: async (candidate, tasks) => evaluation(candidate, tasks),
    evaluateOnExam: async (candidate, tasks) => ({
      ...evaluation(candidate, tasks),
      success: candidate.id === "incumbent" ? 0.5 : 0.9,
    }),
    reviewed: true,
  });
  assert.ok(result.best);
  assert.equal(result.promotion?.decision, "promote");
  assert.equal(result.promoted, true);
  assert.ok(result.best.candidate.diff, "promoted candidate carries a diff");

  const receipt = await applyPromotedHarnessCandidate({
    store,
    candidate: result.best.candidate,
    verdict: result.promotion!,
  });
  assert.equal(store.text, result.best.candidate.text);
  assert.equal(receipt.priorText, original);
  assert.equal(receipt.priorHash, harnessTextHash(original));

  await rollbackHarnessCandidate({ store, receipt });
  assert.equal(store.text, original, "byte-identical restore (exact string equality)");
  assert.equal(store.text.length, original.length);
  assert.equal(harnessTextHash(store.text), receipt.priorHash);
});
