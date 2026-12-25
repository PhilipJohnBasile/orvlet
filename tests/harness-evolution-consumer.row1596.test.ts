// Run with: pnpm exec tsx --test tests/harness-evolution-consumer.row1596.test.ts
// Row 1596 live evolution consumer (specs/predictive-router-and-harness-rows1594-1596.md).
// SYNTHETIC outcomes only: the generator below is scripted and every receipt built here is
// labeled `outcomeSource: "synthetic"`. Real local-model outcomes are evidenced separately
// by scripts/run-harness-evolution-row1596.ts and its committed receipt; nothing in this
// suite claims a real model answered.
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  applyPromotedHarnessCandidate,
  rollbackHarnessCandidate,
  splitHarnessPracticeValidation,
  type HarnessEvolvableCandidate,
} from "../packages/shared/src/harness-evolution.ts";
import {
  buildHarnessTracesFromOutcomes,
  runHarnessEvolutionConsumer,
  verifyHarnessTaskOutput,
  type HarnessTaskCase,
  type HarnessTaskGenerator,
} from "../packages/shared/src/harness-evolution-consumer.ts";
import { buildHarnessEvolutionReceiptBody } from "../packages/shared/src/harness-evolution-receipt.ts";
import {
  fileHarnessArtifactStore,
  listHarnessEvolutionReceipts,
  loadHarnessEvolutionReceipt,
  saveHarnessEvolutionReceipt,
} from "../packages/shared/src/harness-evolution-store-node.ts";

const cases: HarnessTaskCase[] = [
  {
    id: "p1",
    prompt: "Reply with only the word: ready",
    verifier: { kind: "exact", value: "ready" },
    failureKind: "format",
  },
  {
    id: "p2",
    prompt: 'Answer 2+2 as JSON only, like {"answer": 4}.',
    verifier: { kind: "json-field-equals", field: "answer", value: 4 },
    failureKind: "schema-parse",
  },
  {
    id: "p3",
    prompt: "Explain the sky in one sentence. Include the word scattering.",
    verifier: { kind: "contains", value: "scattering" },
    failureKind: "missing-verification",
  },
  {
    id: "p4",
    prompt: "Reply with only the word: steady",
    verifier: { kind: "exact", value: "steady" },
    failureKind: "format",
  },
  {
    id: "p5",
    prompt: 'Answer 3+3 as JSON only, like {"answer": 6}.',
    verifier: { kind: "json-field-equals", field: "answer", value: 6 },
    failureKind: "schema-parse",
  },
  {
    id: "p6",
    prompt: "Describe photosynthesis in one sentence. Include the word sunlight.",
    verifier: { kind: "contains", value: "sunlight" },
    failureKind: "missing-verification",
  },
  {
    id: "e1",
    prompt: "Reply with only the word: done",
    verifier: { kind: "exact", value: "done" },
    failureKind: "format",
  },
  {
    id: "e2",
    prompt: 'Answer 4+4 as JSON only, like {"answer": 8}.',
    verifier: { kind: "json-field-equals", field: "answer", value: 8 },
    failureKind: "schema-parse",
  },
];
const sets = { practice: ["p1", "p2", "p3", "p4", "p5", "p6"], exam: ["e1", "e2"] };
const incumbent: HarnessEvolvableCandidate = {
  id: "incumbent",
  version: "v1",
  text: "# Harness\n\nAnswer the user's request.\n",
  params: { temperature: 0.7 },
};

// Synthetic scripted generator: guidance lines in the candidate system text fix the matching
// failure kinds. This models a helpful harness; it is NOT a model and proves nothing live.
function correctAnswer(taskCase: HarnessTaskCase): string {
  const verifier = taskCase.verifier;
  if (verifier.kind === "exact") return verifier.value;
  if (verifier.kind === "contains") return `One sentence mentioning ${verifier.value}.`;
  return JSON.stringify({ [verifier.field]: verifier.value });
}
function sloppyAnswer(taskCase: HarnessTaskCase): string {
  const verifier = taskCase.verifier;
  if (verifier.kind === "exact") return `The answer is ${verifier.value}, of course.`;
  if (verifier.kind === "contains") return "One sentence without the required word.";
  return "The answer is in prose, not JSON.";
}
const syntheticGenerator: HarnessTaskGenerator = async ({ candidate, taskCase }) => {
  const formatFixed = candidate.text.includes("Validate the output against the required format");
  const verifyFixed = candidate.text.includes("Verify the result with an independent check");
  const fixed = taskCase.failureKind === "missing-verification" ? verifyFixed : formatFixed;
  return { text: fixed ? correctAnswer(taskCase) : sloppyAnswer(taskCase), latencyMs: 10 };
};

const runConsumer = (overrides: Partial<Parameters<typeof runHarnessEvolutionConsumer>[0]> = {}) =>
  runHarnessEvolutionConsumer({
    sets,
    cases,
    incumbent,
    generate: syntheticGenerator,
    seed: 1596,
    maxRounds: 3,
    populationPerParent: 3,
    parentCapacity: 2,
    ...overrides,
  });

test("verifiers grade deterministically and traces carry failure kinds", () => {
  assert.deepEqual(verifyHarnessTaskOutput(cases[0]!, "ready\n"), { pass: true });
  assert.deepEqual(verifyHarnessTaskOutput(cases[0]!, "I am ready."), {
    pass: false,
    failureKind: "format",
  });
  assert.equal(verifyHarnessTaskOutput(cases[1]!, ' {"answer": 4} ').pass, true);
  assert.equal(verifyHarnessTaskOutput(cases[1]!, "not json").pass, false);
  assert.equal(verifyHarnessTaskOutput(cases[1]!, '{"answer": 5}').pass, false);
  const traces = buildHarnessTracesFromOutcomes({
    outcomes: [
      { taskId: "p1", pass: true, latencyMs: 1 },
      { taskId: "p2", pass: false, failureKind: "schema-parse", latencyMs: 1 },
    ],
    split: "practice",
    traceIdPrefix: "seed",
  });
  assert.deepEqual(
    traces.map((trace) => trace.outcome),
    ["pass", "fail"],
  );
  assert.equal(traces[1]!.failureKind, "schema-parse");
});

test("multi-round progression: parent Practice scores never regress and a winner emerges", async () => {
  const run = await runConsumer();
  assert.ok(run.result.rounds.length >= 2, "multiple rounds ran");
  assert.ok(
    run.seedTraces.some((trace) => trace.outcome === "fail"),
    "incumbent failed some train tasks synthetically",
  );
  assert.ok(run.winner, "a winner survived validation");
  assert.equal(run.validationRejected, false);
  assert.equal(run.result.promoted, false, "no Exam gate requested: never auto-promotes");
  const byId = new Map(run.result.lineage.map((entry) => [entry.candidateId, entry]));
  let previousBestParent = -1;
  for (const round of run.result.rounds) {
    const parentScores = round.parentIds.map((id) => byId.get(id)?.practiceSuccess ?? 0);
    const bestParent = Math.max(...parentScores);
    assert.ok(bestParent >= previousBestParent, `round ${round.round} parents did not regress`);
    previousBestParent = bestParent;
  }
  assert.ok(
    (run.winner.practice.success ?? 0) >= 0.75,
    "winner fixed most synthetic train failures",
  );
  // Exam task ids never appear in generation lineage inputs: hunks cite seed traces only.
  assert.ok(run.seedTraces.every((trace) => sets.practice.includes(trace.taskId)));
});

test("diff review: one record per generated candidate, per round, with trace citations", async () => {
  const run = await runConsumer();
  const generated = run.result.lineage.filter((entry) => entry.round > 0);
  assert.equal(run.diffReviews.length, generated.length);
  for (const review of run.diffReviews) {
    assert.ok(review.round >= 1);
    assert.ok(
      ["parent", "dropped", "best", "rejected-validation-regression"].includes(review.disposition),
    );
    for (const hunk of review.appliedHunks) {
      assert.ok(hunk.traceIds.length > 0, "every applied hunk cites its motivating traces");
      assert.ok(
        hunk.traceIds.every((id) => id.startsWith("seed-p")),
        "only Practice seed traces cited",
      );
    }
    if (review.addedLines.length > 0) assert.ok(review.diff.includes("+"), "diff shows additions");
  }
  assert.equal(run.diffReviews.filter((review) => review.disposition === "best").length, 1);
});

test("validation outcomes never influence mutation: lineage is invariant to them", async () => {
  const split = splitHarnessPracticeValidation({ sets, seed: 1596 });
  assert.ok(split.validation.length >= 1);
  const validationTask = split.validation[0]!;
  // Same generator except the validation task always fails for mutated candidates only when
  // graded post-evolution; seed/train behavior is identical, so lineage must not change.
  const hostile: HarnessTaskGenerator = async (input) => {
    if (input.taskCase.id === validationTask && input.candidate.id !== "incumbent") {
      return { text: sloppyAnswer(input.taskCase), latencyMs: 10 };
    }
    return syntheticGenerator(input);
  };
  const baseline = await runConsumer();
  const altered = await runConsumer({ generate: hostile });
  assert.deepEqual(altered.result.lineage, baseline.result.lineage);
  assert.deepEqual(altered.result.rounds, baseline.result.rounds);
});

test("regression rejection: a Practice winner that regresses on validation is rejected", async () => {
  const split = splitHarnessPracticeValidation({ sets, seed: 1596 });
  const validation = new Set(split.validation);
  // Incumbent answers validation tasks correctly; every mutant fails them all. Mutants still
  // win on train (guidance helps there), so the loop best must be rejected by the consumer.
  const regressing: HarnessTaskGenerator = async (input) => {
    if (validation.has(input.taskCase.id)) {
      return {
        text:
          input.candidate.id === "incumbent"
            ? correctAnswer(input.taskCase)
            : sloppyAnswer(input.taskCase),
        latencyMs: 10,
      };
    }
    return syntheticGenerator(input);
  };
  const run = await runConsumer({ generate: regressing, withExamGate: true, reviewed: true });
  assert.ok(run.result.best, "the loop still produced a Practice best");
  assert.equal(run.validationRejected, true);
  assert.equal(run.winner, null, "rejected winner is never offered onward");
  assert.equal(run.result.promotion, undefined, "promotion gate never runs for a rejected winner");
  assert.equal(run.result.promoted, false);
  assert.ok(run.rejectionReasons[0]?.includes("Validation success regressed"));
  const rejected = run.diffReviews.find(
    (review) => review.disposition === "rejected-validation-regression",
  );
  assert.equal(rejected?.candidateId, run.result.best.candidate.id);
});

test("promotion stays human-gated: Exam gate without review rejects, with review can promote", async () => {
  const unreviewed = await runConsumer({ withExamGate: true, reviewed: false });
  assert.equal(unreviewed.result.promotion?.decision, "reject");
  assert.equal(unreviewed.result.promoted, false);
  const reviewed = await runConsumer({ withExamGate: true, reviewed: true });
  assert.equal(reviewed.result.promotion?.decision, "promote");
  assert.equal(reviewed.result.promoted, true);
});

test("persistence: receipt round-trips through the store and tampering is rejected", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harness-evolution-"));
  const run = await runConsumer();
  const body = buildHarnessEvolutionReceiptBody({
    runId: "synthetic-test-1",
    outcomeSource: "synthetic",
    endpoint: "synthetic://scripted-generator",
    modelId: "synthetic-scripted",
    seed: 1596,
    sets,
    run,
  });
  assert.equal(body.outcomeSource, "synthetic", "synthetic provenance is explicit");
  const saved = await saveHarnessEvolutionReceipt({ dir, body });
  const loaded = await loadHarnessEvolutionReceipt(saved.path);
  assert.deepEqual(loaded, saved.receipt);
  assert.equal(loaded.rounds.length, run.result.rounds.length, "round history persisted");
  assert.deepEqual(await listHarnessEvolutionReceipts(dir), [saved.receipt]);
  // Tamper: flip the winner without recomputing the hash.
  const tampered = { ...saved.receipt, winnerId: "smuggled" };
  await writeFile(saved.path, `${JSON.stringify(tampered, null, 2)}\n`, "utf8");
  await assert.rejects(loadHarnessEvolutionReceipt(saved.path), /failed verification/u);
  assert.deepEqual(
    await listHarnessEvolutionReceipts(dir),
    [],
    "tampered history contributes nothing",
  );
  assert.deepEqual(await listHarnessEvolutionReceipts(join(dir, "absent")), []);
});

test("rollback after N rounds: apply through the file store, then restore byte-identically", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harness-artifact-"));
  const artifactPath = join(dir, "harness-artifact.md");
  const original = "# Harness\r\nTrailing spaces   \nÜnïcode ✓\nno trailing newline";
  await writeFile(artifactPath, original, "utf8");
  const run = await runConsumer({
    incumbent: { ...incumbent, text: original },
    withExamGate: true,
    reviewed: true,
  });
  assert.ok(run.result.rounds.length >= 2, "rollback is exercised after multiple rounds");
  assert.ok(run.winner);
  assert.equal(run.result.promotion?.decision, "promote");
  const store = fileHarnessArtifactStore(artifactPath);
  const receipt = await applyPromotedHarnessCandidate({
    store,
    candidate: run.winner.candidate,
    verdict: run.result.promotion!,
  });
  assert.equal(await readFile(artifactPath, "utf8"), run.winner.candidate.text);
  assert.equal(receipt.priorText, original, "rollback receipt recorded the prior text");
  await rollbackHarnessCandidate({ store, receipt });
  assert.equal(await readFile(artifactPath, "utf8"), original, "byte-identical restore");
});
