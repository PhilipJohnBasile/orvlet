// Run with: pnpm exec tsx --test tests/change-review-ranking.test.ts
// specs/multi-agent-commands.md "Ranked verdict": priorities (with the severity fallback), the
// computed verdict, ranking order and the reviewer's summary.
import assert from "node:assert/strict";
import test from "node:test";
import {
  changeReviewFindingPriority,
  computeChangeReviewVerdict,
  formatChangeReviewVerdict,
  parseChangeReviewAnswer,
  rankChangeReviewFindings,
} from "../packages/shared/src/change-review.ts";

const finding = (extra: Record<string, unknown>) => ({ path: "a.js", startLine: 1, endLine: 1, severity: "medium", title: "t", body: "b", ...extra });

test("parses priorities and the summary; a bad priority falls back to the severity", () => {
  const parsed = parseChangeReviewAnswer(
    JSON.stringify({
      findings: [finding({ priority: "P0" }), finding({ priority: "p3" }), finding({ priority: "P9", severity: "high" }), finding({})],
      summary: "  Two real bugs.  ",
    }),
  );
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.findings.map((entry) => entry.priority), ["P0", "P3", undefined, undefined]);
  assert.deepEqual(parsed.findings.map(changeReviewFindingPriority), ["P0", "P3", "P1", "P2"]);
  assert.equal(parsed.summary, "Two real bugs.");
  assert.equal(parsed.droppedCount, 0);
  const noSummary = parseChangeReviewAnswer(JSON.stringify({ findings: [], summary: 42 }));
  assert.ok(noSummary.ok);
  assert.equal(noSummary.summary, undefined);
  assert.equal(parseChangeReviewAnswer(JSON.stringify({ findings: [], extra: 1 })).ok, false);
});

test("the verdict is computed from the priorities", () => {
  const none = computeChangeReviewVerdict([]);
  assert.equal(none.verdict, "no-issues");
  assert.equal(formatChangeReviewVerdict(none), "No issues found");
  const minor = computeChangeReviewVerdict([{ severity: "low" }, { severity: "medium", priority: "P3" }]);
  assert.equal(formatChangeReviewVerdict(minor), "Approve with suggestions — 2 P3");
  const p1 = computeChangeReviewVerdict([{ severity: "high" }, { severity: "low", priority: "P2" }]);
  assert.equal(formatChangeReviewVerdict(p1), "Changes requested — 1 P1, 1 P2");
  const p0 = computeChangeReviewVerdict([{ severity: "low", priority: "P0" }]);
  assert.equal(p0.verdict, "blocking");
  assert.equal(p0.label, "Blocking issues");
});

test("ranks P0 to P3 and keeps the order within a priority", () => {
  const ranked = rankChangeReviewFindings([
    { id: "a", severity: "low" as const },
    { id: "b", severity: "high" as const, priority: "P0" as const },
    { id: "c", severity: "medium" as const },
    { id: "d", severity: "high" as const },
    { id: "e", severity: "medium" as const, priority: "P2" as const },
  ]);
  assert.deepEqual(ranked.map((entry) => entry.id), ["b", "d", "c", "e", "a"]);
});

test("takes the trailing object when the model thinks aloud first", () => {
  const answer = 'Looking at mul.js, the loop is off by one.\n\n```\nfor (let i = 0; i <= b; i++) {}\n```\n\nLet me report.\n\n' +
    JSON.stringify({ findings: [finding({ priority: "P0", title: "Off by one {i <= b}" })], summary: "One bug." });
  const parsed = parseChangeReviewAnswer(answer);
  assert.ok(parsed.ok);
  assert.equal(parsed.findings[0]?.title, "Off by one {i <= b}");
  assert.equal(parsed.summary, "One bug.");
  assert.equal(parseChangeReviewAnswer("No JSON here { not really }").ok, false);
});
