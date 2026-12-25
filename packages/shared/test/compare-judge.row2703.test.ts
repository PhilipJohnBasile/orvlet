import assert from "node:assert/strict";
import { test } from "node:test";
import { buildJudgePrompt, buildScorecard, buildSynthesisPrompt, DEFAULT_COMPARE_RUBRIC, parseSynthesis, rubricSchema } from "../src/compare-judge.js";

const attempts = [
  { id: "a1", model: "m-one", answer: "one", diff: "d1" },
  { id: "a2", model: "m-two", answer: "two", diff: "d2" },
  { id: "a3", model: "judge", answer: "three", diff: "d3" },
];

test("judge prompt is blind, deterministic and maps letters back", () => {
  const first = buildJudgePrompt("task", DEFAULT_COMPARE_RUBRIC, attempts, 7);
  const again = buildJudgePrompt("task", DEFAULT_COMPARE_RUBRIC, attempts, 7);
  assert.deepEqual(first, again);
  assert.deepEqual(Object.values(first.labels).sort(), ["a1", "a2", "a3"]);
  assert.doesNotMatch(first.prompt, /m-one|m-two|judge/);
});

test("scorecard ranks by weighted mean, shares tied ranks and flags self-judging", () => {
  const blinded = { labels: { A: "a1", B: "a2", C: "a3" }, prompt: "" };
  const rubric = DEFAULT_COMPARE_RUBRIC;
  const entries = (letter: string, score: number) => rubric.map((c) => ({ attempt: letter, criterion: c.id, score, reason: "r" }));
  const card = buildScorecard({ scores: [...entries("A", 8), ...entries("B", 8), ...entries("C", 5)] }, rubric, blinded, attempts, "judge");
  assert.ok(card.ok);
  if (!card.ok) return;
  const byId = Object.fromEntries(card.attempts.map((a) => [a.attemptId, a]));
  assert.equal(byId.a1!.rank, 1);
  assert.equal(byId.a2!.rank, 1);
  assert.equal(byId.a3!.rank, 3);
  assert.equal(byId.a3!.judgedBySelf, true);
  assert.equal(byId.a1!.weightedMean, 8);
});

test("invalid judge output is refused with a sentence", () => {
  const blinded = { labels: { A: "a1", B: "a2" }, prompt: "" };
  const rubric = [{ id: "x", label: "X", weight: 1 }];
  assert.equal(buildScorecard({ nope: 1 }, rubric, blinded, attempts, "j").ok, false);
  const missing = buildScorecard({ scores: [{ attempt: "A", criterion: "x", score: 5, reason: "" }] }, rubric, blinded, attempts, "j");
  assert.ok(!missing.ok && /left out B\/x/.test(missing.problem));
  const dup = buildScorecard({ scores: [{ attempt: "A", criterion: "x", score: 5, reason: "" }, { attempt: "A", criterion: "x", score: 6, reason: "" }] }, rubric, blinded, attempts, "j");
  assert.ok(!dup.ok);
  assert.ok(!buildScorecard({ scores: [{ attempt: "A", criterion: "x", score: 11, reason: "" }] }, rubric, blinded, attempts, "j").ok);
  assert.equal(rubricSchema.safeParse([{ id: "x", label: "X", weight: 1 }, { id: "x", label: "Y", weight: 1 }]).success, false);
});

test("synthesis stays a proposal", () => {
  assert.throws(() => buildSynthesisPrompt("t", [attempts[0]!]));
  const proposal = parseSynthesis({ diff: "--- a\n+++ b", note: "n" }, attempts.slice(0, 2));
  assert.ok("status" in proposal && proposal.status === "proposed" && proposal.fromAttempts.join() === "a1,a2");
  assert.ok("problem" in parseSynthesis({ diff: "" }, attempts));
});
