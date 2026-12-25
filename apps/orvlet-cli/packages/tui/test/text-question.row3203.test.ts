import assert from "node:assert/strict";
import test from "node:test";
import { createQuestionPromptState, handleQuestionKey } from "../src/app-question-state.js";
import type { ApprovalPrompt } from "../src/app-model.js";

const title = "Which label should we use?";

function prompt(text = true) {
  const responses: Parameters<ApprovalPrompt["resolve"]>[0][] = [];
  let removed = 0;
  let queue: ApprovalPrompt[] = [{
    questionState: createQuestionPromptState({
      questions: [{
        header: "Label", question: title, multiSelect: false,
        ...(text ? { freeText: true, options: [] } : { options: [
          { label: "One", description: "First" }, { label: "Two", description: "Second" },
        ] }),
      }],
    }),
    cleanup: () => { removed++; },
    request: {} as ApprovalPrompt["request"],
    selectedDecision: "deny",
    resolve: result => { responses.push(result); },
    reject: error => { throw error; },
  }];
  return {
    responses,
    state: () => queue[0]?.questionState,
    removed: () => removed,
    press(...names: string[]) {
      for (const name of names) {
        handleQuestionKey({ name, sequence: name } as Parameters<typeof handleQuestionKey>[0],
          queue[0]!, next => { queue = typeof next === "function" ? next(queue) : next; }, () => {});
      }
    },
  };
}

test("a written answer opens directly, can be corrected, and is sent only after review", () => {
  const q = prompt();
  assert.equal(q.state()?.editingOther, true);
  q.press("space", "return");
  assert.equal(q.state()?.reviewing, false);
  q.press("x", "return");
  assert.equal(q.state()?.reviewing, true);
  assert.equal(q.state()?.answers[title], "x");
  q.press("tab");
  assert.equal(q.state()?.editingOther, true);
  assert.equal(q.state()?.otherBuffer, "x");
  q.press("backspace", "y", "return");
  assert.equal(q.state()?.answers[title], "y");
  assert.equal(q.responses.length, 0);
  q.press("return");
  assert.equal(q.responses.length, 1);
  assert.equal(q.responses[0]?.decision, "modify");
  const input = q.responses[0]?.modifiedInput;
  assert.ok(input);
  assert.deepEqual((input as { answers: unknown }).answers, { [title]: "y" });
  assert.equal(q.removed(), 1);
  assert.equal(q.state(), undefined);
});

test("Escape declines a written question without sending a draft", () => {
  const q = prompt();
  q.press("a", "escape");
  assert.equal(q.responses[0]?.decision, "deny");
  assert.equal(q.responses[0]?.modifiedInput, undefined);
  assert.equal(q.removed(), 1);
  assert.equal(q.state(), undefined);
});

test("ordinary option questions still select and review a choice", () => {
  const q = prompt(false);
  assert.equal(q.state()?.editingOther, false);
  q.press("return");
  assert.equal(q.state()?.answers[title], "One");
  q.press("return");
  assert.equal(q.responses[0]?.decision, "modify");
});
