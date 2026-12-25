// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/evaluationInsightsView.test.ts
// Settings → Evaluations: judge scores in result cells (specs/post-run-model-scorers.md), the
// benchmark suite buttons (specs/evaluations.md) and the result table's result positions.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { EvaluationRunDetail } from "@orvlet/shared/evaluations";
import type { EvaluationScore } from "@orvlet/shared/evaluation-insights";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { EvaluationResultCell } from "../src/settings/EvaluationResultCell.js";
import { EvaluationSuitesRow } from "../src/settings/evaluations/EvaluationSuitesRow.js";
import { buildEvaluationTable, formatJudgeScore } from "../src/settings/evaluationsModel.js";

function score(overrides: Partial<EvaluationScore>): EvaluationScore {
  return {
    runId: "r", resultSeq: 1, scorerId: "j1", scorerName: "Clarity", judgeModel: "p/m", status: "scored", score: 8,
    scaleMin: 1, scaleMax: 10, passed: true, reasoning: "Clear.", error: null, scoredAt: 1, ...overrides,
  };
}

const run: EvaluationRunDetail = {
  runId: "r", workspaceKey: "/p", status: "finished", startedAt: 1, finishedAt: 2, cases: ["a", "b"], models: ["m/x"], parallel: false,
  passed: 1, total: 2, error: null,
  results: [
    { caseName: "a", caseFile: "evals/a.yaml", model: "m/x", status: "passed", durationMs: 1200, inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: null, sessionId: null, transcriptPath: "/t", assertions: [] },
    { caseName: "b", caseFile: "evals/b.yaml", model: "m/x", status: "failed", durationMs: 800, inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: null, sessionId: null, transcriptPath: null, assertions: [{ description: "file contains", passed: false }] },
  ],
};

test("judge scores are formatted with the scale and the pass mark", () => {
  assert.equal(formatJudgeScore(score({})), "Clarity 8/10 ✓");
  assert.equal(formatJudgeScore(score({ score: 3.25, passed: false })), "Clarity 3.3/10 ✗");
  assert.equal(formatJudgeScore(score({ status: "error", score: null, passed: null })), "Clarity: error");
});

test("table cells know their result's position and render its scores", () => {
  const table = buildEvaluationTable(run);
  assert.deepEqual(table.rows.map((row) => row.cells[0]?.seq), [1, 2]);
  const html = renderToStaticMarkup(
    createElement(OrvletIntlProvider, null,
      createElement(EvaluationResultCell, {
        cell: table.rows[1]!.cells[0]!,
        scores: [score({ resultSeq: 2, score: 2, passed: false, reasoning: "Missing the file." }), score({ resultSeq: 2, scorerId: "j2", scorerName: "Tone", status: "error", score: null, passed: null, error: "no JSON" })],
        onOpenTranscript: () => undefined,
      }),
    ),
  );
  assert.match(html, /data-evaluation-score="Clarity"[^>]*>Clarity 2\/10 ✗/);
  assert.match(html, /title="Missing the file\."/);
  assert.match(html, /title="no JSON"/);
  assert.match(html, /Tone: error/);
});

test("the suite buttons offer the bundled suites and mark ones already in the project", () => {
  const html = renderToStaticMarkup(
    createElement(EvaluationSuitesRow, {
      service: { addSuite: async () => ({ path: "" }) },
      workspacePath: "/p",
      existingCaseNames: ["aime-style 01 multiples", "mine"],
      onAdded: () => undefined,
    }),
  );
  assert.match(html, /disabled="" data-evaluation-suite="aime-style"/);
  assert.match(html, /AIME-style math added/);
  assert.match(html, /data-evaluation-suite="agentic-tools"/);
  assert.doesNotMatch(html, /disabled="" data-evaluation-suite="agentic-tools"/);
  assert.match(html, /Nothing is downloaded/);
});
