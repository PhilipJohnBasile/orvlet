// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2197: deterministic coreset selection for quantization recovery.
// Run with: pnpm exec tsx --test tests/distillation-coreset-row2197.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { selectCoreset, adjudicateRecovery, type CoresetCandidate } from "../packages/desktop/src/main/training/distillationCoresetRow2197.ts";

const candidate = (id: string, source: string, prompt = `prompt ${id}`, difficulty?: number): CoresetCandidate => ({
  id, source, prompt, completion: `answer ${id}`, difficulty,
});

test("the coreset is deterministic for the same seed and changes with the seed", () => {
  const candidates = Array.from({ length: 20 }, (_, index) => candidate(`c${index}`, index % 2 ? "a" : "b", undefined, index / 20));
  const first = selectCoreset(candidates, { maximumSamples: 6, perSourceLimit: 4, seed: "s1" });
  const again = selectCoreset(candidates, { maximumSamples: 6, perSourceLimit: 4, seed: "s1" });
  const other = selectCoreset(candidates, { maximumSamples: 6, perSourceLimit: 4, seed: "s2" });
  assert.deepEqual(first, again);
  assert.equal(first.selected.length, 6);
  assert.equal(first.digest.length, 64);
  assert.notDeepEqual(first.selected.map((item) => item.id), other.selected.map((item) => item.id));
});

test("duplicate prompts, held-out prompts and empty rows are excluded", () => {
  const selection = selectCoreset([
    candidate("keep", "a", "Write a function"),
    candidate("dupe", "a", "  write   A function "),
    candidate("held", "a", "Solve the two-sum problem"),
    { id: "empty", source: "a", prompt: " ", completion: "" },
  ], { maximumSamples: 10, perSourceLimit: 10, holdOutPrompts: ["solve the TWO-SUM problem"] });
  assert.deepEqual(selection.selected.map((item) => item.id), ["keep"]);
  assert.deepEqual(selection.excluded.map((item) => `${item.id}:${item.reason}`).sort(),
    ["dupe:duplicate-prompt", "empty:empty", "held:hold-out"]);
});

test("sources are capped and fill round-robin up to the sample limit", () => {
  const candidates = [
    ...Array.from({ length: 6 }, (_, index) => candidate(`a${index}`, "a")),
    ...Array.from({ length: 6 }, (_, index) => candidate(`b${index}`, "b")),
  ];
  const selection = selectCoreset(candidates, { maximumSamples: 5, perSourceLimit: 3, seed: "round" });
  assert.equal(selection.selected.length, 5);
  assert.deepEqual(selection.sources, { a: 3, b: 2 });
  assert.equal(selection.excluded.filter((item) => item.reason === "source-cap").length, 3);
  assert.equal(selection.excluded.filter((item) => item.reason === "sample-cap").length, 4);
});

test("difficulty buckets report the spread of the selected sample", () => {
  const candidates = [0.05, 0.3, 0.55, 0.9].map((difficulty, index) => candidate(`d${index}`, "a", `p${index}`, difficulty));
  const selection = selectCoreset(candidates, { maximumSamples: 4, perSourceLimit: 4, seed: "buckets" });
  assert.deepEqual(selection.buckets, [1, 1, 1, 1]);
});

test("limits must be positive integers", () => {
  assert.throws(() => selectCoreset([], { maximumSamples: 0, perSourceLimit: 1 }), /positive integers/);
  assert.throws(() => selectCoreset([], { maximumSamples: 1, perSourceLimit: 1.5 }), /positive integers/);
});

const evidence = (overrides: Partial<Parameters<typeof adjudicateRecovery>[0]> = {}) => ({
  teacher: { id: "teacher-16bit", score: 82.4 },
  recovered: { id: "student-4bit-recovered", score: 81.6, steps: 220 },
  qat: { id: "student-4bit-qat", score: 81.9, steps: 640 },
  coresetDigest: "a".repeat(64),
  heldOut: { samples: 128, digest: "b".repeat(64) },
  ...overrides,
});

test("a recovery inside one point of the teacher in fewer steps passes", () => {
  const verdict = adjudicateRecovery(evidence());
  assert.equal(verdict.passes, true);
  assert.equal(verdict.withinTeacherGap, true);
  assert.equal(verdict.fewerStepsThanQAT, true);
  assert.ok(Math.abs(verdict.teacherGap - 0.8) < 1e-9);
  assert.equal(verdict.stepRatio, 220 / 640);
  assert.equal(verdict.attestationDigest.length, 64);
  assert.deepEqual(verdict.problems, []);
});

test("more than one point below the teacher fails without failing the step clause", () => {
  const verdict = adjudicateRecovery(evidence({ recovered: { id: "student-4bit-recovered", score: 81.3, steps: 220 } }));
  assert.equal(verdict.passes, false);
  assert.equal(verdict.withinTeacherGap, false);
  assert.equal(verdict.fewerStepsThanQAT, true);
  assert.match(verdict.problems[0] ?? "", /1\.10 points below/);
});

test("recovery ahead of the teacher passes, and equal or more steps fail", () => {
  const ahead = adjudicateRecovery(evidence({ recovered: { id: "student-4bit-recovered", score: 83, steps: 220 } }));
  assert.equal(ahead.passes, true);
  assert.ok(ahead.teacherGap < 0);
  const equal = adjudicateRecovery(evidence({ qat: { id: "student-4bit-qat", score: 81.9, steps: 220 } }));
  assert.equal(equal.fewerStepsThanQAT, false);
  assert.equal(equal.passes, false);
});

test("the attestation binds the coreset and every result", () => {
  const first = adjudicateRecovery(evidence());
  assert.equal(first.attestationDigest, adjudicateRecovery(evidence()).attestationDigest);
  const otherCoreset = adjudicateRecovery(evidence({ coresetDigest: "c".repeat(64) }));
  assert.notEqual(first.attestationDigest, otherCoreset.attestationDigest);
  const otherSteps = adjudicateRecovery(evidence({ recovered: { id: "student-4bit-recovered", score: 81.6, steps: 221 } }));
  assert.notEqual(first.attestationDigest, otherSteps.attestationDigest);
});

test("malformed recovery evidence is refused", () => {
  assert.throws(() => adjudicateRecovery(evidence({ teacher: { id: "teacher-16bit", score: 101 } })), /percentage/);
  assert.throws(() => adjudicateRecovery(evidence({ recovered: { id: "s", score: 80, steps: 0 } })), /positive integers/);
  assert.throws(() => adjudicateRecovery(evidence({ coresetDigest: "not-a-digest" })), /64-hex/);
  assert.throws(() => adjudicateRecovery(evidence({ heldOut: { samples: 0, digest: "b".repeat(64) } })), /positive integer/);
  assert.throws(() => adjudicateRecovery(evidence({ recovered: { id: "teacher-16bit", score: 81, steps: 10 } })), /different artifacts/);
});
