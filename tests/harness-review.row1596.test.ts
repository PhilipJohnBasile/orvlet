// Run with: pnpm exec tsx --test tests/harness-review.row1596.test.ts
// Row 1596 diff review after an evolution run (specs/predictive-router-and-harness-rows1594-1596.md,
// "Diff review and promotion after the run"). SYNTHETIC outcomes only: the scripted generator is
// not a model and every receipt here is labeled `synthetic`. The live run is evidenced by its
// own committed receipts.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  applyPromotedHarnessCandidate,
  rollbackHarnessCandidate,
  type HarnessEvolvableCandidate,
} from "../packages/shared/src/harness-evolution.ts";
import {
  runHarnessEvolutionConsumer,
  type HarnessTaskCase,
  type HarnessTaskGenerator,
} from "../packages/shared/src/harness-evolution-consumer.ts";
import { buildHarnessEvolutionReceiptBody } from "../packages/shared/src/harness-evolution-receipt.ts";
import {
  fileHarnessArtifactStore,
  saveHarnessEvolutionReceipt,
} from "../packages/shared/src/harness-evolution-store-node.ts";
import {
  harnessCumulativeReviewDiff,
  harnessReviewDecisionSchema,
  harnessReviewVerdict,
  type HarnessReviewDecision,
} from "../packages/shared/src/harness-review.ts";
import { canonicalJson } from "../packages/shared/src/qualification-receipt.ts";

const sha256Hex = (text: string) => createHash("sha256").update(text).digest("hex");

const cases: HarnessTaskCase[] = [
  { id: "p1", prompt: "Reply with only the word: ready", verifier: { kind: "exact", value: "ready" }, failureKind: "format" },
  { id: "p2", prompt: "Reply with only the word: steady", verifier: { kind: "exact", value: "steady" }, failureKind: "format" },
  { id: "p3", prompt: "Reply with only the word: go", verifier: { kind: "exact", value: "go" }, failureKind: "format" },
  { id: "p4", prompt: "Reply with only the word: on", verifier: { kind: "exact", value: "on" }, failureKind: "format" },
  { id: "p5", prompt: "Reply with only the word: up", verifier: { kind: "exact", value: "up" }, failureKind: "format" },
  { id: "p6", prompt: "Reply with only the word: in", verifier: { kind: "exact", value: "in" }, failureKind: "format" },
  { id: "e1", prompt: "Reply with only the word: done", verifier: { kind: "exact", value: "done" }, failureKind: "format" },
  { id: "e2", prompt: "Reply with only the word: set", verifier: { kind: "exact", value: "set" }, failureKind: "format" },
];
const sets = { practice: ["p1", "p2", "p3", "p4", "p5", "p6"], exam: ["e1", "e2"] };
const incumbent: HarnessEvolvableCandidate = {
  id: "incumbent",
  version: "v1",
  text: "# Harness\n\nAnswer the user's request.\n",
  params: { temperature: 0.7 },
};
// Scripted: the format guidance line fixes every exact-answer task. Not a model.
const generate: HarnessTaskGenerator = async ({ candidate, taskCase }) => {
  const value = taskCase.verifier.kind === "exact" ? taskCase.verifier.value : "";
  const fixed = candidate.text.includes("Validate the output against the required format");
  return { text: fixed ? value : `The answer is ${value}.`, latencyMs: 5 };
};

async function finishedRun(dir: string) {
  const run = await runHarnessEvolutionConsumer({
    sets,
    cases,
    incumbent,
    generate,
    seed: 1596,
    maxRounds: 2,
    populationPerParent: 2,
    parentCapacity: 2,
    validationCount: 2,
    withExamGate: true,
  });
  const body = buildHarnessEvolutionReceiptBody({
    runId: "review-test",
    outcomeSource: "synthetic",
    endpoint: "scripted",
    modelId: "scripted",
    harnessDelivery: "prompt-prefix",
    seed: 1596,
    sets,
    run,
    incumbent,
  });
  return (await saveHarnessEvolutionReceipt({ dir, body })).receipt;
}

function decide(
  receipt: Awaited<ReturnType<typeof finishedRun>>,
  overrides: Partial<Omit<HarnessReviewDecision, "contentHash">> = {},
): HarnessReviewDecision {
  const diff = harnessCumulativeReviewDiff(receipt) ?? "";
  const body = {
    schemaVersion: 1 as const,
    kind: "harness-review-decision" as const,
    runId: receipt.runId,
    runContentHash: receipt.contentHash,
    candidateId: receipt.winnerArtifact!.candidateId,
    diffSha256: sha256Hex(diff),
    decision: "approve" as const,
    reviewer: "test reviewer",
    decidedAt: "2026-10-20T12:00:00.000Z",
    ...overrides,
  };
  return harnessReviewDecisionSchema.parse({ ...body, contentHash: `sha256:${sha256Hex(canonicalJson(body))}` });
}

test("the run itself never promotes; the receipt carries artifacts and Exam evidence for review", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-harness-review-"));
  const receipt = await finishedRun(dir);
  assert.equal(receipt.promoted, false, "reviewed defaults to false inside the run");
  assert.equal(receipt.harnessDelivery, "prompt-prefix");
  assert.ok(receipt.winnerArtifact && receipt.incumbentArtifact && receipt.exam);
  const diff = harnessCumulativeReviewDiff(receipt)!;
  assert.match(diff, /^--- a\/incumbent\n\+\+\+ b\//u);
  assert.match(diff, /\+.*Validate the output against the required format/u);
});

test("approval of the exact shown diff promotes, applies and rolls back byte-identically", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-harness-review-"));
  const receipt = await finishedRun(dir);
  const outcome = harnessReviewVerdict({ receipt, decision: decide(receipt), sha256Hex });
  assert.equal(outcome.verdict.decision, "promote", outcome.verdict.reasons.join("; "));
  const artifactPath = join(dir, "harness.md");
  const store = fileHarnessArtifactStore(artifactPath);
  await store.write(incumbent.text);
  const applied = await applyPromotedHarnessCandidate({ store, candidate: outcome.candidate!, verdict: outcome.verdict });
  assert.equal(await readFile(artifactPath, "utf8"), receipt.winnerArtifact!.text);
  await rollbackHarnessCandidate({ store, receipt: applied });
  assert.equal(await readFile(artifactPath, "utf8"), incumbent.text);
});

test("a rejection, another diff, another run or another candidate never promotes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-harness-review-"));
  const receipt = await finishedRun(dir);
  const cases: Array<[string, HarnessReviewDecision]> = [
    ["reject", decide(receipt, { decision: "reject" })],
    ["other diff", decide(receipt, { diffSha256: "0".repeat(64) })],
    ["other run", decide(receipt, { runContentHash: `sha256:${"1".repeat(64)}` })],
    ["other candidate", decide(receipt, { candidateId: "incumbent" })],
  ];
  for (const [name, decision] of cases) {
    const outcome = harnessReviewVerdict({ receipt, decision, sha256Hex });
    assert.notEqual(outcome.verdict.decision, "promote", name);
    assert.equal(outcome.candidate, undefined, name);
  }
  const withoutExam = { ...receipt, exam: undefined };
  assert.equal(harnessReviewVerdict({ receipt: withoutExam, decision: decide(receipt), sha256Hex }).verdict.decision, "needs-exam");
  const rejected = { ...receipt, validationRejected: true };
  assert.equal(harnessReviewVerdict({ receipt: rejected, decision: decide(receipt), sha256Hex }).verdict.decision, "reject");
});
