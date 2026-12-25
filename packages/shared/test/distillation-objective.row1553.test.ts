// Run with: pnpm exec tsx --test packages/shared/test/distillation-objective.row1553.test.ts
// Tokenizer-aligned logit and probability distillation objective (row 1553,
// specs/training-and-creation-capabilities.md). Pure: no model, no training worker.
import assert from "node:assert/strict";
import test from "node:test";
import { computeDistillationLoss, DISTILLATION_LABELS } from "../src/train-and-export/distillationObjectiveV153Row1553.js";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const teacherTok = { tokenizerSHA256: HASH_A, vocabSize: 4 };
const studentTok = { tokenizerSHA256: HASH_A, vocabSize: 4 };

function input(overrides: Record<string, unknown> = {}) {
  return {
    temperature: 2,
    teacherTokenizer: teacherTok,
    studentTokenizer: studentTok,
    alignment: { kind: "identical" },
    positions: [
      { masked: true, teacher: { kind: "full-logits", logits: [1, 2, 0.5, -1] }, studentLogits: [0.2, 1.5, 0, -0.5] },
    ],
    ...overrides,
  };
}

test("identical teacher and student distributions give zero full-vocabulary KL", () => {
  const logits = [1, 2, 0.5, -1];
  const result = computeDistillationLoss(
    input({ positions: [{ masked: true, teacher: { kind: "full-logits", logits }, studentLogits: logits }] }),
  );
  assert.equal(result.status, "measured");
  if (result.status !== "measured") return;
  assert.equal(result.label, DISTILLATION_LABELS.full);
  assert.equal(result.k, null);
  assert.ok(Math.abs(result.loss) < 1e-12);
});

test("full-distribution loss is positive, temperature-scaled and averaged over masked positions only", () => {
  const masked = { masked: true, teacher: { kind: "full-logits", logits: [1, 2, 0.5, -1] }, studentLogits: [0.2, 1.5, 0, -0.5] };
  const ignored = { masked: false, teacher: null, studentLogits: [9, 0, 0, 0] };
  const single = computeDistillationLoss(input({ positions: [masked] }));
  const withIgnored = computeDistillationLoss(input({ positions: [masked, ignored] }));
  assert.equal(single.status, "measured");
  assert.equal(withIgnored.status, "measured");
  if (single.status !== "measured" || withIgnored.status !== "measured") return;
  assert.ok(single.loss > 0);
  assert.equal(withIgnored.maskedPositions, 1);
  assert.ok(Math.abs(single.loss - withIgnored.loss) < 1e-12);
});

test("explicit bijective alignment permutes teacher ids before comparison", () => {
  const teacherLogits = [1, 2, 0.5, -1];
  // Teacher id i corresponds to student id perm[i]; student logits are the permuted teacher logits.
  const perm = [2, 0, 3, 1];
  const studentLogits = [0, 0, 0, 0];
  perm.forEach((s, t) => {
    studentLogits[s] = teacherLogits[t] ?? 0;
  });
  const result = computeDistillationLoss(
    input({
      teacherTokenizer: { tokenizerSHA256: HASH_B, vocabSize: 4 },
      alignment: { kind: "explicit-map", teacherToStudent: perm },
      positions: [{ masked: true, teacher: { kind: "full-logits", logits: teacherLogits }, studentLogits }],
    }),
  );
  assert.equal(result.status, "measured");
  if (result.status !== "measured") return;
  assert.ok(Math.abs(result.loss) < 1e-12);
});

test("top-k payloads are labeled as approximations with their k", () => {
  const result = computeDistillationLoss(
    input({
      positions: [
        {
          masked: true,
          teacher: {
            kind: "topk-logits",
            k: 2,
            entries: [
              { token: 1, logit: 2 },
              { token: 0, logit: 1 },
            ],
          },
          studentLogits: [0.2, 1.5, 0, -0.5],
        },
      ],
    }),
  );
  assert.equal(result.status, "measured");
  if (result.status !== "measured") return;
  assert.equal(result.label, DISTILLATION_LABELS.topk);
  assert.equal(result.k, 2);
});

test("sequence-only targets never produce a logit KL value", () => {
  const result = computeDistillationLoss(
    input({ positions: [{ masked: true, teacher: { kind: "sequence-only", token: 1 }, studentLogits: [0, 0, 0, 0] }] }),
  );
  assert.equal(result.status, "sequence-only");
  assert.equal("loss" in result, false);
});

test("refuses missing teacher probabilities on masked positions", () => {
  const result = computeDistillationLoss(
    input({ positions: [{ masked: true, teacher: null, studentLogits: [0, 0, 0, 0] }] }),
  );
  assert.equal(result.status, "refused");
});

test("refuses identical alignment across different tokenizers", () => {
  const result = computeDistillationLoss(input({ teacherTokenizer: { tokenizerSHA256: HASH_B, vocabSize: 4 } }));
  assert.equal(result.status, "refused");
});

test("refuses explicit maps that are not bijections", () => {
  const result = computeDistillationLoss(
    input({ alignment: { kind: "explicit-map", teacherToStudent: [0, 0, 2, 3] } }),
  );
  assert.equal(result.status, "refused");
});

test("refuses mismatched logit lengths and mixed teacher payload kinds", () => {
  const short = computeDistillationLoss(
    input({ positions: [{ masked: true, teacher: { kind: "full-logits", logits: [1, 2] }, studentLogits: [0, 0, 0, 0] }] }),
  );
  assert.equal(short.status, "refused");
  const mixed = computeDistillationLoss(
    input({
      positions: [
        { masked: true, teacher: { kind: "full-logits", logits: [1, 2, 0.5, -1] }, studentLogits: [0, 0, 0, 0] },
        { masked: true, teacher: { kind: "sequence-only", token: 0 }, studentLogits: [0, 0, 0, 0] },
      ],
    }),
  );
  assert.equal(mixed.status, "refused");
});

test("refuses top-k entries outside the alignment or repeating a token", () => {
  const outside = computeDistillationLoss(
    input({
      positions: [
        {
          masked: true,
          teacher: { kind: "topk-logits", k: 1, entries: [{ token: 9, logit: 1 }] },
          studentLogits: [0, 0, 0, 0],
        },
      ],
    }),
  );
  assert.equal(outside.status, "refused");
  const repeat = computeDistillationLoss(
    input({
      positions: [
        {
          masked: true,
          teacher: {
            kind: "topk-logits",
            k: 2,
            entries: [
              { token: 1, logit: 1 },
              { token: 1, logit: 0 },
            ],
          },
          studentLogits: [0, 0, 0, 0],
        },
      ],
    }),
  );
  assert.equal(repeat.status, "refused");
});

test("refuses invalid temperature and no masked positions", () => {
  assert.equal(computeDistillationLoss(input({ temperature: 0 })).status, "refused");
  assert.equal(
    computeDistillationLoss(input({ positions: [{ masked: false, teacher: null, studentLogits: [0, 0, 0, 0] }] })).status,
    "refused",
  );
});
