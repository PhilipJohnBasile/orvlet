// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2029 (specs/review-and-diff.md, "Guide rail"): the guide rail model, the walk (Start, Next, Back
// skipping steps whose file is outside the scope) and the N / P key filter.
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildGuideRailModel,
  getGuideRailKey,
  nextGuideStep,
  normalizeGuidePath,
  previousGuideStep,
  type GuideRailFinding,
} from "../src/lib/reviewGuideRail.js";

const scope = [
  { changePath: "/w/src/a.ts", path: "src/a.ts" },
  { changePath: "/w/src/c.ts", path: "src/c.ts" },
  { changePath: "/w/src/e.ts", path: "src/e.ts" },
];
const finding = (id: string, path: string, priority: GuideRailFinding["priority"] = "P1"): GuideRailFinding => ({
  id,
  path,
  changePath: `/w/${path}`,
  severity: "high",
  priority,
});

test("row 2029: steps are numbered in reading order; a file outside the scope is disabled", () => {
  const model = buildGuideRailModel({
    readingOrder: [
      { path: "src/a.ts", why: "Contract" },
      { path: "src/b.ts", why: "Outside the view" },
      { path: "./src/c.ts", why: "Implementation" },
      { path: "src/a.ts", why: "repeated" },
      { path: "src/d.ts", why: "Also outside" },
      { path: "src/e.ts", why: "Callers" },
    ],
    scope,
    openFindings: [finding("f1", "src/c.ts", "P2"), finding("f2", "src/a.ts", "P1"), finding("f3", "src/c.ts", "P3")],
  });
  assert.deepEqual(model.steps.map((step) => [step.index, step.path, step.enabled]), [
    [0, "src/a.ts", true],
    [1, "src/b.ts", false],
    [2, "./src/c.ts", true],
    [3, "src/d.ts", false],
    [4, "src/e.ts", true],
  ]);
  assert.equal(model.enabledCount, 3);
  assert.deepEqual(model.steps[0]!.findings.map((item) => item.id), ["f2"]);
  assert.deepEqual(model.steps[2]!.findings.map((item) => item.id), ["f1", "f3"]);
  assert.equal(model.steps[1]!.changePath, null);
  assert.equal(model.steps[1]!.findings.length, 0);
  assert.equal(model.steps[2]!.changePath, "/w/src/c.ts");
});

test("row 2029: the verdict comes from the open findings' priorities", () => {
  const none = buildGuideRailModel({ readingOrder: [{ path: "src/a.ts", why: "" }], scope, openFindings: [] });
  assert.equal(none.verdict.verdict, "no-issues");
  assert.equal(none.verdictText, "No issues found");
  const some = buildGuideRailModel({
    readingOrder: [{ path: "src/a.ts", why: "" }],
    scope,
    openFindings: [finding("1", "src/a.ts", "P1"), finding("2", "src/a.ts", "P3")],
  });
  assert.equal(some.verdictText, "Changes requested — 1 P1, 1 P3");
  assert.equal(some.openFindingCount, 2);
});

test("row 2029: Next and Back walk the enabled steps and skip disabled ones", () => {
  const { steps } = buildGuideRailModel({
    readingOrder: [
      { path: "src/a.ts", why: "" },
      { path: "src/b.ts", why: "" },
      { path: "src/c.ts", why: "" },
      { path: "src/d.ts", why: "" },
      { path: "src/e.ts", why: "" },
    ],
    scope,
    openFindings: [],
  });
  assert.equal(nextGuideStep(steps, -1), 0, "Start");
  assert.equal(nextGuideStep(steps, 0), 2, "skips the disabled step 1");
  assert.equal(nextGuideStep(steps, 2), 4, "skips the disabled step 3");
  assert.equal(nextGuideStep(steps, 4), null, "end");
  assert.equal(previousGuideStep(steps, 4), 2);
  assert.equal(previousGuideStep(steps, 2), 0);
  assert.equal(previousGuideStep(steps, 0), null);
});

test("row 2029: when no step is in scope Start finds nothing", () => {
  const { steps, enabledCount } = buildGuideRailModel({ readingOrder: [{ path: "x.ts", why: "" }], scope, openFindings: [] });
  assert.equal(enabledCount, 0);
  assert.equal(nextGuideStep(steps, -1), null);
});

test("row 2029: path normalisation", () => {
  assert.equal(normalizeGuidePath("./src\\a.ts"), "src/a.ts");
  assert.equal(normalizeGuidePath("/src/a.ts"), "src/a.ts");
});

test("row 2029: N and P are ignored with modifiers, after preventDefault and while typing", () => {
  const base = { metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, target: { tagName: "DIV" } };
  assert.equal(getGuideRailKey({ ...base, key: "n" }), "next");
  assert.equal(getGuideRailKey({ ...base, key: "P" }), "back");
  assert.equal(getGuideRailKey({ ...base, key: "j" }), null);
  assert.equal(getGuideRailKey({ ...base, key: "n", metaKey: true }), null);
  assert.equal(getGuideRailKey({ ...base, key: "n", shiftKey: true }), null);
  assert.equal(getGuideRailKey({ ...base, key: "n", defaultPrevented: true }), null);
  for (const tagName of ["INPUT", "TEXTAREA", "SELECT"]) assert.equal(getGuideRailKey({ ...base, key: "n", target: { tagName } }), null);
  assert.equal(getGuideRailKey({ ...base, key: "n", target: { tagName: "DIV", isContentEditable: true } }), null);
});
