// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/modelComparisonsView.test.ts
// Settings → Compare models (specs/model-comparisons.md): the turn view in both modes, the metrics
// line, the selection rules and the leaderboard table.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toModelComparisonView, type ModelComparison } from "@orvlet/shared/model-comparisons";
import { ComparisonTurnView } from "../src/settings/model-comparisons/ComparisonTurnView.js";
import { ArenaLeaderboard } from "../src/settings/model-comparisons/ArenaLeaderboard.js";
import {
  answerMetricsLine,
  canRunCouncil,
  comparisonSelectionProblem,
  councilChairLine,
  councilPanelState,
  councilScoreLines,
  defaultChairModel,
  defaultLevelFor,
} from "../src/settings/model-comparisons/modelComparisonsModel.js";

const choices = [
  { id: "cloud/big", label: "Cloud · Big", reasoningLevels: ["low", "high"] },
  { id: "local/small", label: "Local · Small", reasoningLevels: ["default"] },
];

type StoredCouncil = ModelComparison["turns"][number]["council"];

function stored(mode: "side-by-side" | "blind", voted: boolean, council?: StoredCouncil): ModelComparison {
  return {
    version: 1,
    id: "abcdefgh-2",
    title: "t",
    mode,
    models: ["cloud/big", "local/small"],
    reasoningLevels: ["high", null],
    createdAt: 1,
    updatedAt: 1,
    revision: 3,
    turns: [
      {
        id: "turn-1",
        prompt: "Explain recursion",
        createdAt: 1,
        order: [1, 0],
        answers: [
          { modelIndex: 0, status: "done", text: "Big answer", durationMs: 2000, inputTokens: 100, outputTokens: 400 },
          { modelIndex: 1, status: "done", text: "Small answer", durationMs: 1000, inputTokens: 100, outputTokens: 50 },
        ],
        ...(voted ? { vote: { verdict: "b" as const, votedAt: 5, note: "clearer" } } : {}),
        ...(council ? { council } : {}),
      },
    ],
  };
}

function render(comparison: ModelComparison, handlers: { onVote?: () => void; onRunCouncil?: () => void } = {}): string {
  const view = toModelComparisonView(comparison, false);
  return renderToStaticMarkup(
    createElement(ComparisonTurnView, {
      turn: view.turns[0]!,
      mode: comparison.mode,
      models: view.models,
      reasoningLevels: view.reasoningLevels,
      choices,
      ...handlers,
    }),
  );
}

const DONE_COUNCIL: StoredCouncil = {
  status: "done",
  chairModel: "cloud/big",
  createdAt: 9,
  durationMs: 2000,
  inputTokens: 300,
  outputTokens: 400,
  consensus: "Both define a base case.",
  disagreements: ["Only one gives an example."],
  scores: [
    { modelIndex: 0, score: 9, rationale: "Complete and clear." },
    { modelIndex: 1, score: 6.5, rationale: "Correct but thin." },
  ],
  recommendation: "Use the big model's answer.",
};

test("side by side shows each model with its level and end-to-end numbers", () => {
  const html = render(stored("side-by-side", false));
  assert.match(html, /Cloud · Big \(high\)/);
  assert.match(html, /Local · Small/);
  assert.match(html, /2\.0 s · 100 in \/ 400 out · 200\.0 tok\/s end-to-end/);
  assert.doesNotMatch(html, /A is better/);
});

test("a blind turn shows Response A and B without names or numbers until the vote", () => {
  const before = render(stored("blind", false), { onVote: () => undefined });
  assert.match(before, /Response A/);
  assert.match(before, /Response B/);
  assert.doesNotMatch(before, /Cloud · Big|Local · Small|tok\/s/);
  // order [1, 0]: the small model's answer is Response A.
  assert.ok(before.indexOf("Small answer") < before.indexOf("Big answer"));
  assert.match(before, /A is better/);
  assert.match(before, /Both are bad/);
  const after = render(stored("blind", true), { onVote: () => undefined });
  assert.match(after, /Response A · Local · Small/);
  assert.match(after, /Response B · Cloud · Big \(high\)/);
  assert.match(after, /Your vote: B is better — clearer/);
  assert.doesNotMatch(after, /A is better<\/button>/);
});

test("metrics, defaults and selection rules", () => {
  assert.equal(answerMetricsLine({ model: null, status: "pending", text: "" }), null);
  assert.equal(answerMetricsLine({ model: "x/y", status: "done", text: "", durationMs: 1500, outputTokens: 3 }), "1.5 s · — in / 3 out");
  assert.equal(defaultLevelFor(choices[0]), "low");
  assert.equal(defaultLevelFor(undefined), null);
  assert.equal(comparisonSelectionProblem("blind", ["a/b"]), "Choose exactly two models for a blind comparison.");
  assert.equal(comparisonSelectionProblem("side-by-side", ["a/b", "c/d"]), null);
  assert.equal(comparisonSelectionProblem("side-by-side", ["1/a", "2/b", "3/c", "4/d", "5/e"]), "Choose at most four models.");
});

test("the council panel offers Run council on a finished turn and stays absent without a handler", () => {
  const absent = render(stored("side-by-side", false), { onRunCouncil: () => undefined });
  assert.match(absent, /data-comparison-council-status="absent"/);
  assert.match(absent, /Council verdict/);
  assert.match(absent, /Run council/);
  assert.doesNotMatch(render(stored("side-by-side", false)), /data-comparison-council/);
  const view = toModelComparisonView(stored("side-by-side", false), false);
  assert.equal(councilPanelState(view.turns[0]!), "absent");
  assert.equal(canRunCouncil(view.turns[0]!, "side-by-side"), true);
  assert.equal(defaultChairModel(view.turns[0]!, view.models, choices), "cloud/big", "the comparison's first model chairs by default");
  const blindView = toModelComparisonView(stored("blind", false), false);
  assert.equal(canRunCouncil(blindView.turns[0]!, "blind"), false, "an unvoted blind turn cannot run a council");
  assert.doesNotMatch(render(stored("blind", false, DONE_COUNCIL), { onRunCouncil: () => undefined }), /base case/, "a blind verdict stays hidden before the vote");
});

test("the council panel shows pending, done and error verdicts", () => {
  const pending = render(stored("side-by-side", false, { status: "pending", chairModel: "cloud/big", createdAt: 9 }), {
    onRunCouncil: () => undefined,
  });
  assert.match(pending, /data-comparison-council-status="pending"/);
  assert.match(pending, /The council chair is reading the answers/);
  assert.match(pending, /Run again/);

  const done = render(stored("side-by-side", false, DONE_COUNCIL), { onRunCouncil: () => undefined });
  assert.match(done, /data-comparison-council-status="done"/);
  assert.match(done, /Both define a base case\./);
  assert.match(done, /Only one gives an example\./);
  assert.match(done, /9 \/ 10 · Cloud · Big/);
  assert.match(done, /Complete and clear\./);
  assert.match(done, /6\.5 \/ 10 · Local · Small/);
  assert.match(done, /Use the big model&#x27;s answer\.|Use the big model's answer\./);
  assert.match(done, /Chair: Cloud · Big · 2\.0 s · 300 in \/ 400 out · 200\.0 tok\/s end-to-end/);

  const failed = render(
    stored("side-by-side", false, { status: "error", chairModel: "cloud/big", createdAt: 9, error: "The chair's reply could not be read." }),
    { onRunCouncil: () => undefined },
  );
  assert.match(failed, /data-comparison-council-status="error"/);
  assert.match(failed, /could not be read/);

  const voted = render(stored("blind", true, DONE_COUNCIL), { onRunCouncil: () => undefined });
  assert.match(voted, /Both define a base case\./, "a voted blind turn shows its verdict");

  const verdict = toModelComparisonView(stored("side-by-side", false, DONE_COUNCIL), false).turns[0]!.council!;
  assert.equal(councilPanelState({ ...toModelComparisonView(stored("side-by-side", false, DONE_COUNCIL), false).turns[0]! }), "done");
  assert.deepEqual(
    councilScoreLines(verdict, choices).map((line) => [line.score, line.label]),
    [["9 / 10", "Cloud · Big"], ["6.5 / 10", "Local · Small"]],
  );
  assert.equal(councilChairLine(verdict, choices), "Chair: Cloud · Big · 2.0 s · 300 in / 400 out · 200.0 tok/s end-to-end");
  assert.equal(defaultChairModel(toModelComparisonView(stored("side-by-side", false, DONE_COUNCIL), false).turns[0]!, ["local/small"], choices), "cloud/big", "the previous chair is offered for a re-run");
});

test("the leaderboard table lists ratings, records and history", () => {
  const html = renderToStaticMarkup(
    createElement(ArenaLeaderboard, {
      standings: [
        { model: "local/small", votes: 2, wins: 2, losses: 0, ties: 0, winRate: 1, rating: 1031.3 },
        { model: "cloud/big", votes: 2, wins: 0, losses: 2, ties: 0, winRate: 0, rating: 968.7 },
      ],
      votes: [{ comparisonId: "c", turnId: "t", votedAt: Date.UTC(2026, 8, 1), modelA: "local/small", modelB: "cloud/big", verdict: "a" }],
      choices,
    }),
  );
  assert.match(html, /Local · Small(?:<\/span>)*<\/td><td[^>]*>1031/);
  assert.match(html, /100%/);
  assert.match(html, /A: Local · Small · B: Cloud · Big/);
  assert.match(renderToStaticMarkup(createElement(ArenaLeaderboard, { standings: [], votes: [], choices })), /No votes yet/);
});
