// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/change-review.row2029.test.ts
// Row 2029 (specs/review-and-diff.md, "Guide rail"): the reviewer is asked for a reading order and the
// answer's reading order is parsed leniently (bad or repeated steps are skipped, never failing the answer).
import assert from "node:assert/strict";
import test from "node:test";
import { parseChangeReviewAnswer, normalizeChangeReviewReadingOrder } from "@orvlet/shared/change-review";
import { buildChangeReviewMessages } from "../src/review/change-review-loop.ts";

test("row 2029: the system prompt asks for a reading order of the changed files", () => {
  const messages = buildChangeReviewMessages({
    sourceLabel: "unstaged changes",
    workspaceRoot: "/w",
    files: [{ path: "src/a.ts", patch: "@@ -1 +1 @@\n-a\n+b" }],
    rules: [],
  });
  const system = String(messages[0]!.content);
  assert.match(system, /"readingOrder"/);
  assert.match(system, /order a human should read/);
});

test("row 2029: the answer's reading order is kept in order; invalid, repeated and extra steps are skipped", () => {
  const answer = JSON.stringify({
    findings: [],
    summary: "Looks fine.",
    readingOrder: [
      { path: "src/contract.ts", why: "The new type everything else uses" },
      { path: "src/contract.ts", why: "repeated" },
      { path: "", why: "empty path" },
      { path: "src/impl.ts" },
      { path: "src/impl.ts", why: "Implements it", extra: true },
      { path: "src/ui.tsx", why: "Renders it" },
    ],
  });
  const parsed = parseChangeReviewAnswer(answer);
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.readingOrder, [
    { path: "src/contract.ts", why: "The new type everything else uses" },
    { path: "src/ui.tsx", why: "Renders it" },
  ]);
  assert.equal(parsed.summary, "Looks fine.");
});

test("row 2029: an answer without a reading order, or with a malformed one, still parses", () => {
  const without = parseChangeReviewAnswer(JSON.stringify({ findings: [] }));
  assert.ok(without.ok);
  assert.equal(without.readingOrder, undefined);
  for (const bad of ["x", 3, { path: "a" }, null]) {
    const parsed = parseChangeReviewAnswer(JSON.stringify({ findings: [], readingOrder: bad }));
    assert.ok(parsed.ok, `readingOrder ${JSON.stringify(bad)}`);
    assert.equal(parsed.readingOrder, undefined);
  }
  assert.deepEqual(normalizeChangeReviewReadingOrder(undefined), []);
});

test("row 2029: the reading order is capped at 30 steps", () => {
  const readingOrder = Array.from({ length: 40 }, (_, index) => ({ path: `f${index}.ts`, why: "" }));
  const parsed = parseChangeReviewAnswer(JSON.stringify({ findings: [], readingOrder }));
  assert.ok(parsed.ok);
  assert.equal(parsed.readingOrder?.length, 30);
  assert.equal(parsed.readingOrder?.[29]?.path, "f29.ts");
});
