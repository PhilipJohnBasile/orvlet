import assert from "node:assert/strict";
import test from "node:test";
import {
  advance, buildReview, canAdvance, canSubmit, isReviewStep, whyLine,
  type WizardQuestion, type WizardState,
} from "../src/v4/questionWizard.js";

const qs: WizardQuestion[] = [
  { header: "A", question: "Qa?", options: [{ label: "x" }, { label: "y" }] },
  { header: "B", question: "Qb?", options: [{ label: "p" }] },
];
const s = (step: number, answers: WizardState["answers"]): WizardState => ({ step, answers });

test("Next advances through questions and ends on Review, which alone shows Submit", () => {
  let state = s(0, [{ selected: [] }, { selected: [] }]);
  assert.equal(canAdvance(qs, state), false);
  state = s(0, [{ selected: ["x"] }, { selected: [] }]);
  assert.equal(canSubmit(qs, state), false);
  state = advance(qs, state);
  assert.equal(state.step, 1);
  state = advance(qs, s(1, [{ selected: ["x"] }, { custom: " own " , selected: [] }]));
  assert.equal(isReviewStep(qs, state), true);
  assert.equal(canSubmit(qs, state), true);
  assert.equal(canAdvance(qs, state), false);
  assert.equal(canSubmit(qs, s(2, [{ selected: ["x"] }, { selected: [] }])), false);
});
test("Review lists selected, custom answers and per-option notes", () => {
  const review = buildReview(qs, s(2, [{ selected: ["x"], notes: { x: " why not y " } }, { selected: [], custom: " own " }]));
  assert.deepEqual(review[0]!.notes, [{ option: "x", note: "why not y" }]);
  assert.deepEqual(review[1]!.answers, ["own"]);
});
test("Why line only on a recommended option", () => {
  assert.equal(whyLine({ label: "a", recommended: true, why: " faster " }), "Why: faster");
  assert.equal(whyLine({ label: "a", why: "faster" }), null);
  assert.equal(whyLine({ label: "a", recommended: true }), null);
});
test("single question needs no Review page", () => {
  assert.equal(canSubmit([qs[0]!], s(0, [{ selected: ["x"] }])), true);
});
