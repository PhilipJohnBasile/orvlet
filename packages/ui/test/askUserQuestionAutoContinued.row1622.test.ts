// Row 1622 (specs/non-blocking-questions.md "Unanswered blocking questions"): the persisted tool part
// of a question that auto-continued keeps only the model text, and the transcript must still read it
// as "no answers" so the step stays marked "No answer; continued automatically" after reload.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/askUserQuestionAutoContinued.row1622.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { ASK_USER_QUESTION_NO_ANSWER_MODEL_CONTENT } from "@orvlet/shared";
import { readAskUserQuestionAnswers } from "../src/lib/askUserQuestion.js";

const input = {
  questions: [
    {
      question: "Which date library should this project use?",
      header: "Choice",
      multiSelect: false,
      options: [{ label: "Option A" }, { label: "Option B" }],
    },
  ],
};

test("the persisted no-answer model text reads as empty answers", () => {
  assert.deepEqual(readAskUserQuestionAnswers({ input, output: ASK_USER_QUESTION_NO_ANSWER_MODEL_CONTENT }), {});
  assert.deepEqual(
    readAskUserQuestionAnswers({ input, raw: { rawOutput: ASK_USER_QUESTION_NO_ANSWER_MODEL_CONTENT } }),
    {},
  );
});

test("answered and unrelated outputs are not mistaken for an auto-continue", () => {
  assert.deepEqual(
    readAskUserQuestionAnswers({ input, output: { answers: { "Which date library should this project use?": "Option A" } } }),
    { "Which date library should this project use?": "Option A" },
  );
  assert.equal(
    readAskUserQuestionAnswers({
      input,
      output: 'User has answered your questions: "Which date library should this project use?"="Option A".',
    }),
    undefined,
  );
  assert.equal(readAskUserQuestionAnswers({ input, output: "AskUserQuestion was declined" }), undefined);
});

 test("empty model input answers do not turn an answered prose result into auto-continue", () => {
  assert.equal(readAskUserQuestionAnswers({
    input: { ...input, answers: {} },
    output: 'User has answered your questions: "Which date library should this project use?"="Option A".',
  }), undefined);
  assert.deepEqual(readAskUserQuestionAnswers({ input: { ...input, answers: {} }, output: { answers: {} } }), {});
});
