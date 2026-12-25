// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2028 (specs/plan-step-review.md): the strict verdict contract. Run with:
// pnpm exec tsx --tsconfig packages/shared/tsconfig.json --test packages/shared/test/plan-step-review.row2028.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  PLAN_STEP_REVIEW_TOOL_NAMES,
  buildPlanStepFixRequest,
  parsePlanStepReviewAnswer,
  planStepFindingToChangeReviewFinding,
  resolvePlanStepFixRounds,
  validatePlanStepReviewVerdict,
} from "../src/plan-step-review.js";

const valid = {
  verdict: "request_changes",
  summary: "The parser drops the last line.",
  findings: [{ path: "src/parse.ts", line: 12, severity: "major", body: "Off by one: the loop stops before the last line." }],
  readingOrder: [{ path: "src/parse.ts", why: "The changed function." }],
};

test("a valid verdict parses, including fenced and trailing-object answers", () => {
  const plain = parsePlanStepReviewAnswer(JSON.stringify(valid));
  assert.equal(plain.ok, true);
  if (plain.ok) assert.deepEqual(plain.verdict, valid);
  assert.equal(parsePlanStepReviewAnswer(`\`\`\`json\n${JSON.stringify(valid)}\n\`\`\``).ok, true);
  assert.equal(parsePlanStepReviewAnswer(`<think>hmm</think>Here is my verdict: ${JSON.stringify(valid)}`).ok, true);
  const approve = parsePlanStepReviewAnswer(JSON.stringify({ verdict: "approve", summary: "Fine.", findings: [] }));
  assert.equal(approve.ok, true);
});

test("an unknown key anywhere makes the answer invalid", () => {
  assert.equal(parsePlanStepReviewAnswer(JSON.stringify({ ...valid, confidence: 0.9 })).ok, false);
  assert.equal(
    parsePlanStepReviewAnswer(JSON.stringify({ ...valid, findings: [{ ...valid.findings[0], title: "x" }] })).ok,
    false,
  );
  assert.equal(
    parsePlanStepReviewAnswer(JSON.stringify({ ...valid, readingOrder: [{ path: "a", why: "b", extra: 1 }] })).ok,
    false,
  );
});

test("a wrong enum, type or cardinality is invalid", () => {
  assert.equal(parsePlanStepReviewAnswer(JSON.stringify({ ...valid, verdict: "approved" })).ok, false);
  assert.equal(parsePlanStepReviewAnswer(JSON.stringify({ ...valid, verdict: "lgtm" })).ok, false);
  assert.equal(
    parsePlanStepReviewAnswer(JSON.stringify({ ...valid, findings: [{ ...valid.findings[0], severity: "high" }] })).ok,
    false,
  );
  assert.equal(
    parsePlanStepReviewAnswer(JSON.stringify({ ...valid, findings: [{ ...valid.findings[0], line: "12" }] })).ok,
    false,
  );
  assert.equal(parsePlanStepReviewAnswer(JSON.stringify({ ...valid, findings: [{ ...valid.findings[0], line: 0 }] })).ok, false);
  // request_changes without a finding would strand the worker with nothing to fix.
  assert.equal(parsePlanStepReviewAnswer(JSON.stringify({ ...valid, findings: [] })).ok, false);
  assert.equal(parsePlanStepReviewAnswer(JSON.stringify({ verdict: "approve", findings: [] })).ok, false, "summary is required");
});

test("non-JSON and empty answers fail, never approve", () => {
  for (const answer of ["", "Looks good to me", "approve", "{not json}", "[]", '{"verdict":"approve"', "```\nnot json\n```"]) {
    const result = parsePlanStepReviewAnswer(answer);
    assert.equal(result.ok, false, answer);
  }
  assert.equal(validatePlanStepReviewVerdict(undefined).ok, false);
  assert.equal(validatePlanStepReviewVerdict(null).ok, false);
  assert.equal(validatePlanStepReviewVerdict({ verdict: "approve" }).ok, false);
  assert.equal(parsePlanStepReviewAnswer(42 as unknown as string).ok, false);
});

test("the reviewer's tools are read-only and include the spec reads but no spec writes", () => {
  assert.deepEqual([...PLAN_STEP_REVIEW_TOOL_NAMES], ["Read", "Grep", "Glob", "Bash", "SpecGrep", "SpecGet", "SpecSlice", "SpecValidate"]);
  for (const forbidden of ["Write", "Edit", "SpecCreate", "SpecEditFrontmatter", "WebFetch"]) {
    assert.ok(!(PLAN_STEP_REVIEW_TOOL_NAMES as readonly string[]).includes(forbidden), forbidden);
  }
});

test("fix rounds read as 0-3 with a default of 2", () => {
  assert.equal(resolvePlanStepFixRounds(undefined), 2);
  assert.equal(resolvePlanStepFixRounds(0), 0);
  assert.equal(resolvePlanStepFixRounds(3), 3);
  assert.equal(resolvePlanStepFixRounds(4), 2);
  assert.equal(resolvePlanStepFixRounds(-1), 2);
  assert.equal(resolvePlanStepFixRounds(1.5), 2);
  assert.equal(resolvePlanStepFixRounds("2"), 2);
});

test("findings map to Review pane findings tagged with the step, and the fix request lists them", () => {
  const mapped = planStepFindingToChangeReviewFinding({ path: "a.ts", line: 7, severity: "blocker", body: "Crashes on empty input.\nGuard it." }, "Add the parser");
  assert.deepEqual(
    { ...mapped },
    { path: "a.ts", startLine: 7, endLine: 7, severity: "high", priority: "P0", title: "[Add the parser] Crashes on empty input.", body: "Crashes on empty input.\nGuard it." },
  );
  assert.equal(planStepFindingToChangeReviewFinding({ path: "a.ts", severity: "nit", body: "x" }, "s").startLine, 1);
  const text = buildPlanStepFixRequest({ step: "Add the parser", round: 1, fixRounds: 2, summary: "One bug.", findings: valid.findings as never });
  assert.match(text, /plan step "Add the parser"/u);
  assert.match(text, /fix round 1 of 2/u);
  assert.match(text, /1\. \[major\] src\/parse\.ts:12 - Off by one/u);
});
