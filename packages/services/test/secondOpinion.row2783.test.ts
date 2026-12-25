// Run with: pnpm exec tsx --test packages/services/test/secondOpinion.row2783.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { checkTurnAgainstGoal, isDemoted, isDifferentFamily, modelFamily, parseOpinion, passRate } from "../src/second-look/secondOpinion.ts";
import type { SecondLookTurn } from "../src/second-look/secondLook.ts";

const turn: SecondLookTurn = { workspaceKey: "/w", taskId: "t", turnId: "1", userRequest: "add retry and tests", finalReply: "Added retry.", changedFiles: ["a.ts"], commands: [], testsRan: false };

test("families: known vendors map, different families are independent, unknown is never independent", () => {
  assert.equal(modelFamily("claude-sonnet-5-5"), "claude");
  assert.equal(modelFamily("Qwen3.8-27B"), "qwen");
  assert.equal(modelFamily("my-private-model"), null);
  assert.equal(isDifferentFamily("claude", "qwen"), true);
  assert.equal(isDifferentFamily("qwen", "qwen"), false);
  assert.equal(isDifferentFamily("qwen", null), false);
});

test("parse: disagreements are capped at three and trimmed; none means agree; junk is null", () => {
  assert.deepEqual(parseOpinion('{"agrees":false,"disagreements":["a","b","c","d"," "]}'), { agrees: false, disagreements: ["a", "b", "c"] });
  assert.deepEqual(parseOpinion('<think>x</think>{"agrees":true,"disagreements":[]}'), { agrees: true, disagreements: [] });
  assert.equal(parseOpinion("no json"), null);
});

test("pass rate and demotion: nothing is demoted before five ratings; a checker under 40% useful is", () => {
  assert.equal(passRate({ useful: 0, falseAlarms: 0 }), null);
  assert.equal(isDemoted({ useful: 0, falseAlarms: 4 }), false);
  assert.equal(isDemoted({ useful: 1, falseAlarms: 4 }), true);
  assert.equal(isDemoted({ useful: 2, falseAlarms: 3 }), false);
  assert.equal(passRate({ useful: 3, falseAlarms: 1 }), 0.75);
});

test("check: the request has no tools, a returned tool call is refused, usage is returned", async () => {
  const calls: Array<{ system: string; user: string }> = [];
  const ok = await checkTurnAgainstGoal(turn, async (request) => {
    calls.push(request);
    return { text: '{"agrees":false,"disagreements":["Tests were requested but none were added."]}', attemptedToolCall: false, usage: { promptTokens: 10, completionTokens: 5 } };
  });
  assert.equal(ok?.agrees, false);
  assert.deepEqual(ok?.disagreements, ["Tests were requested but none were added."]);
  assert.deepEqual(ok?.usage, { promptTokens: 10, completionTokens: 5 });
  assert.match(calls[0]!.user, /add retry and tests/u);
  const refused = await checkTurnAgainstGoal(turn, async () => ({ text: '{"agrees":false,"disagreements":["x"]}', attemptedToolCall: true }));
  assert.equal(refused?.refusedToolCall, true);
  assert.deepEqual(refused?.disagreements, []);
});
