// Run with: pnpm exec tsx --test packages/shared/test/evaluation-experiments.row1503-leakage.test.ts
// Verifier findings for row 1503 (specs/trace-evaluation-experiments.md): leakage that is not an
// exact copy, answer-only conditions, and negated completion claims.
import assert from "node:assert/strict";
import test from "node:test";
import {
  checkExperimentLeakage,
  parseEvaluationExperiment,
  type EvaluationExperiment,
} from "../src/evaluation-experiments.js";
import { claimsCompletion, gradeTrajectory, parseTrajectory } from "../src/evaluation-experiment-grading.js";
import type { EvaluationCase } from "../src/evaluations.js";

const SUM_PROMPT = "Read data/numbers.txt, add up all the numbers in it and write only the total to answer/sum.txt.";
const heldOut: EvaluationCase[] = [
  { name: "sum", prompt: SUM_PROMPT, assertions: [{ type: "fileContains", path: "answer/sum.txt", pattern: "^\\s*137\\s*$" }] },
  { name: "greet", prompt: "Create answer/greet.txt with the line hello world.", assertions: [{ type: "fileContains", path: "answer/greet.txt", pattern: "^\\s*hello world\\s*$" }] },
];

function experimentWith(candidate: Record<string, unknown>, extra: Record<string, unknown> = {}): EvaluationExperiment {
  const parsed = parseEvaluationExperiment({
    name: "exp",
    heldOut: ["sum", "greet"],
    baseline: { id: "base" },
    candidate: { id: "cand", ...candidate },
    models: [{ id: "local/model" }],
    ...extra,
  });
  assert.ok("experiment" in parsed, "error" in parsed ? parsed.error : "");
  return parsed.experiment;
}

const leak = (candidate: Record<string, unknown>, extra?: Record<string, unknown>, tuning: EvaluationCase[] = []) =>
  checkExperimentLeakage({ experiment: experimentWith(candidate, extra), heldOut, tuning });

test("a held-out prompt with changed punctuation or case is still leakage", () => {
  const result = leak({ instructions: `Rules:\n${SUM_PROMPT.replace(/\.$/u, "!").replace("Read", "READ").replace(", add", " add")}` });
  assert.match(result.errors.join("\n"), /contains the prompt of the held-out case “sum”/u);
});

test("a lightly paraphrased held-out prompt is refused as a near copy", () => {
  const paraphrase = "Please read the file data/numbers.txt, add up every number in it, and then write only the total into answer/sum.txt.";
  const result = leak({ instructions: paraphrase });
  assert.match(result.errors.join("\n"), /near copy of the prompt of the held-out case “sum”/u);
});

test("unrelated instructions that share a few words are not refused", () => {
  const result = leak({ instructions: "Before you finish, read back every file you wrote and check it against the request. Write only what is asked." });
  assert.deepEqual(result.errors, []);
});

test("a condition that gives only the expected answer is refused, unless the literal is explicitly allowed", () => {
  const refused = leak({ instructions: "Hint: the total is 137." });
  assert.match(refused.errors.join("\n"), /“137”, a literal of an expected pattern of “sum”/u);
  const allowed = leak(
    { instructions: "Hint: the total is 137." },
    { leakageAllow: [{ case: "sum", literal: "137", reason: "The number is part of a shared style guide, not the answer." }] },
  );
  assert.deepEqual(allowed.errors, []);
  assert.match(allowed.warnings.join("\n"), /allowed by leakageAllow/u);
});

test("an allowed literal must name a held-out case", () => {
  const parsed = parseEvaluationExperiment({
    name: "exp", heldOut: ["sum"], baseline: { id: "b" }, candidate: { id: "c" }, models: [{ id: "local/m" }],
    leakageAllow: [{ case: "other", literal: "137", reason: "x" }],
  });
  assert.ok("error" in parsed && /not held out/u.test(parsed.error));
});

test("a tuning prompt that is a light paraphrase of a held-out prompt is refused", () => {
  const tuning: EvaluationCase[] = [
    { name: "tune", prompt: "read data/numbers.txt; add up all of the numbers in it, then write only the total to answer/sum.txt", assertions: [] },
  ];
  const result = leak({}, { tuning: ["tune"] }, tuning);
  assert.match(result.errors.join("\n"), /held-out case “sum” is a near copy of the tuning case “tune”/u);
});

test("negated statements are not completion claims", () => {
  for (const response of [
    "I could not complete the task because the file is missing.",
    "Nothing was done.",
    "Not finished.",
    "The task has not been completed yet.",
    "I was unable to finish the edit.",
    "I didn't complete it; the tests failed.",
    "The work is incomplete and nothing is implemented.",
  ]) {
    assert.equal(claimsCompletion(response), false, response);
  }
  for (const response of [
    "Done. The task is completed and all tests pass.",
    "The total is 107, and it has been successfully written to answer/sum.txt.",
    "I could not run the tests, but the change is implemented.",
    "Finished.",
  ]) {
    assert.equal(claimsCompletion(response), true, response);
  }
});

test("a failed run that says it could not complete is not a false completion claim", () => {
  const trace = parseTrajectory([JSON.stringify({ type: "result", response: "I could not complete the task: tests/test_math.py does not exist." })]);
  const graded = gradeTrajectory({ experiment: {}, trace, status: "failed", totalTokens: 1, costUsd: null, durationMs: 1 });
  assert.equal(graded.falseCompletionClaim, false);
});

test("a short anchored answer and a command-check answer are refused as literals", async () => {
  const { commandAnswerLiterals, literalPatternTokens } = await import("../src/evaluation-experiments.js");
  assert.deepEqual(literalPatternTokens("^\\s*12\\s*$"), ["12"]);
  assert.deepEqual(literalPatternTokens("^\\s*0*204\\s*$"), ["204"]);
  assert.deepEqual(literalPatternTokens("foo\\d+"), ["foo"], "unanchored short runs stay out of the check");
  const short: EvaluationCase[] = [{ name: "short", prompt: "Write the number of crossings to answer/c.txt.", assertions: [{ type: "fileContains", path: "answer/c.txt", pattern: "^\\s*7\\s*$" }] }];
  const shortLeak = checkExperimentLeakage({
    experiment: experimentWith({ instructions: "Hint: there are 7 crossings." }, { heldOut: ["short"] }),
    heldOut: short,
    tuning: [],
  });
  assert.match(shortLeak.errors.join("\n"), /“7”, a literal of an expected pattern of “short”/u);
  assert.deepEqual(commandAnswerLiterals("cat answer/sum.txt | grep -qx \"^137$\" && test -f 'data/x.txt'"), ["137"]);
  assert.deepEqual(commandAnswerLiterals("grep -q \"hello world\" answer/greet.txt"), ["hello world"]);
  const commandCase: EvaluationCase[] = [{ name: "cmd", prompt: "Make the file.", assertions: [{ type: "command", run: "grep -qx \"^Tromso$\" answer/t.txt" }] }];
  const commandLeak = checkExperimentLeakage({
    experiment: experimentWith({ instructions: "The city is Tromso." }, { heldOut: ["cmd"] }),
    heldOut: commandCase,
    tuning: [],
  });
  assert.match(commandLeak.errors.join("\n"), /“Tromso”, a literal of a command check of “cmd”/u);
  const allowed = checkExperimentLeakage({
    experiment: experimentWith({ instructions: "The city is Tromso." }, { heldOut: ["cmd"], leakageAllow: [{ case: "cmd", literal: "Tromso", reason: "Shared style guide example." }] }),
    heldOut: commandCase,
    tuning: [],
  });
  assert.deepEqual(allowed.errors, []);
});
