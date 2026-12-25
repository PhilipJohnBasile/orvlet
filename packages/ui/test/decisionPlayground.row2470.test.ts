// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/decisionPlayground.row2470.test.ts
// The typed-decision playground (specs/decision-playground.md; ledger row 2470): prompt, strict
// answer parsing, movement between runs and the three exports.
import assert from "node:assert/strict";
import test from "node:test";
import {
  answerMovement,
  decisionMessages,
  exportCurl,
  exportMcpConfig,
  exportPython,
  parseDecisionAnswers,
  restoreRun,
  type DecisionQuestion,
  type DecisionRun,
} from "../src/settings/decision-playground/decisionPlayground.js";

const questions: DecisionQuestion[] = [
  { id: "q1", question: "Which channel?", options: ["email", "chat", "phone"] },
  { id: "q2", question: "How urgent?", options: ["low", "normal", "high"] },
];

test("the prompt lists every question and its closed options", () => {
  const messages = decisionMessages(questions);
  assert.equal(messages[0]!.role, "system");
  assert.match(messages[0]!.content, /exactly one JSON object/u);
  assert.match(messages[1]!.content, /id: q1/u);
  assert.match(messages[1]!.content, /"email", "chat", "phone"/u);
  assert.match(messages[1]!.content, /id: q2/u);
});

test("answers are checked against the options, never guessed", () => {
  assert.deepEqual(parseDecisionAnswers('{"answers":[{"id":"q1","answer":"chat"},{"id":"q2","answer":"high"}]}', questions), [
    { questionId: "q1", choice: "chat", raw: "chat", status: "answered" },
    { questionId: "q2", choice: "high", raw: "high", status: "answered" },
  ]);
  // A fence and a think block are removed.
  const fenced = parseDecisionAnswers('```json\n{"answers":[{"id":"q1","answer":"email"},{"id":"q2","answer":"low"}]}\n```', questions);
  assert.deepEqual(fenced.map((answer) => answer.choice), ["email", "low"]);
  assert.deepEqual(parseDecisionAnswers('Text\n</think>\n{"answers":[{"id":"q1","answer":"phone"},{"id":"q2","answer":"normal"}]}', questions).map((answer) => answer.choice), ["phone", "normal"]);
  // A value outside the options and a missing question are invalid.
  const invalid = parseDecisionAnswers('{"answers":[{"id":"q1","answer":"pager"}]}', questions);
  assert.equal(invalid[0]!.status, "invalid");
  assert.equal(invalid[0]!.choice, null);
  assert.equal(invalid[0]!.raw, "pager");
  assert.equal(invalid[1]!.status, "invalid");
  assert.match(invalid[1]!.error!, /did not answer/u);
  // Not JSON at all: every question invalid, not a throw.
  assert.equal(parseDecisionAnswers("I choose chat.", questions).every((answer) => answer.status === "invalid"), true);
});

function runAt(at: number, answers: Record<string, Array<string | null>>): DecisionRun {
  return {
    id: `run-${at}`,
    at,
    models: [{ id: "fixture/model-alpha", label: "Alpha" }, { id: "fixture/model-beta", label: "Beta" }],
    questions,
    answers: Object.fromEntries(
      Object.entries(answers).map(([model, choices]) => [
        model,
        choices.map((choice, index) => ({ questionId: questions[index]!.id, choice, raw: choice ?? "", status: choice ? "answered" as const : "invalid" as const })),
      ]),
    ),
    durationMs: 5,
  };
}

test("movement names only the answers that changed between two runs", () => {
  const first = runAt(1, { "fixture/model-alpha": ["chat", "high"], "fixture/model-beta": ["email", "low"] });
  const second = runAt(2, { "fixture/model-alpha": ["chat", "normal"], "fixture/model-beta": ["email", "low"] });
  const movements = answerMovement(first, second);
  assert.equal(movements.length, 4);
  const moved = movements.filter((movement) => movement.moved);
  assert.deepEqual(moved.map((movement) => [movement.modelId, movement.questionId, movement.previous, movement.current]), [
    ["fixture/model-alpha", "q2", "high", "normal"],
  ]);
  assert.deepEqual(answerMovement(null, second), []);
});

test("a restored run is a deep copy that keeps its questions, answers and models", () => {
  const run = runAt(3, { "fixture/model-alpha": ["chat", "high"], "fixture/model-beta": ["email", "low"] });
  const restored = restoreRun(run);
  assert.deepEqual(restored, run);
  restored.answers["fixture/model-alpha"]![0]!.choice = "phone";
  assert.equal(run.answers["fixture/model-alpha"]![0]!.choice, "chat", "the stored run is unchanged");
});

test("the three exports carry the model, the exact prompt and no made-up key", () => {
  const model = { id: "fixture/model-alpha", label: "Alpha" };
  const curl = exportCurl(model, questions);
  assert.match(curl, /\/v1\/chat\/completions/u);
  assert.match(curl, /"model":"fixture\/model-alpha"/u);
  assert.match(curl, /Which channel/u);
  const python = exportPython(model, questions);
  assert.match(python, /urllib\.request/u);
  assert.match(python, /fixture\/model-alpha/u);
  assert.match(python, /ORVLET_API_KEY/u);
  const mcp = JSON.parse(exportMcpConfig());
  assert.deepEqual(mcp, { mcpServers: { orvlet: { command: "orvlet", args: ["mcp", "serve"] } } });
});
