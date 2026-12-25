// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/locationStrip.row2067.test.tsx
// Captioned location strip and next delivery step (specs/location-strip.md, ledger row 2067).
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildLocationSegments,
  derivePullRequestSteps,
  deriveRemoteStep,
  summariseChecks,
  type LocationStripInput,
} from "../src/location-strip/locationStripModel.js";
import { LocationStrip } from "../src/location-strip/LocationStrip.js";

function input(overrides: Partial<LocationStripInput> = {}): LocationStripInput {
  return {
    projectName: "Orvlet",
    workspaceName: "feature-x",
    branch: "feature-x",
    baseRef: "main",
    remote: { hasRemote: true, published: true, ahead: 0, behind: 0 },
    commitsAheadOfBase: 2,
    ...overrides,
  };
}

test("remote step: Publish, Push N, Sync, none", () => {
  assert.equal(deriveRemoteStep(input({ remote: { hasRemote: true, published: false, ahead: 0, behind: 0 } }))?.label, "Publish");
  assert.equal(deriveRemoteStep(input({ remote: { hasRemote: true, published: true, ahead: 3, behind: 0 } }))?.label, "Push 3");
  assert.equal(deriveRemoteStep(input({ remote: { hasRemote: true, published: true, ahead: 3, behind: 1 } }))?.id, "sync");
  assert.equal(deriveRemoteStep(input()), null);
  assert.equal(deriveRemoteStep(input({ remote: { hasRemote: false, published: false, ahead: 0, behind: 0 } })), null);
  assert.equal(deriveRemoteStep(input({ remote: { hasRemote: true, published: false, ahead: 0, behind: 0 }, commitsAheadOfBase: 0 })), null);
  assert.equal(deriveRemoteStep(input({ branch: null })), null);
});

const openPr = { number: 7, state: "open" as const, isDraft: false, mergeable: "MERGEABLE", checks: "passed" as const };

test("pull request steps: open PR, fix, ready, merge ordering", () => {
  assert.deepEqual(derivePullRequestSteps(input({ pullRequest: null })).map((s) => s.id), ["open-pr"]);
  assert.deepEqual(derivePullRequestSteps(input({ pullRequest: null, commitsAheadOfBase: 0 })), []);
  assert.deepEqual(derivePullRequestSteps(input({ pullRequest: openPr })).map((s) => s.id), ["merge"]);
  assert.deepEqual(
    derivePullRequestSteps(input({ pullRequest: { ...openPr, isDraft: true, checks: "failing" } })).map((s) => s.id),
    ["fix-with-agent", "ready-for-review"],
  );
  assert.deepEqual(
    derivePullRequestSteps(input({ pullRequest: { ...openPr, checks: "failing" } })).map((s) => s.id),
    ["fix-with-agent"],
  );
  assert.deepEqual(derivePullRequestSteps(input({ pullRequest: { ...openPr, mergeable: "CONFLICTING" } })), []);
  assert.deepEqual(derivePullRequestSteps(input({ pullRequest: { ...openPr, state: "merged" } })), []);
});

test("an unpushed or behind branch gives the PR no primary and a base branch gets none", () => {
  const ahead = { hasRemote: true, published: true, ahead: 1, behind: 0 };
  assert.deepEqual(derivePullRequestSteps(input({ remote: ahead, pullRequest: openPr })), []);
  assert.deepEqual(derivePullRequestSteps(input({ remote: ahead, pullRequest: null })), []);
  assert.deepEqual(derivePullRequestSteps(input({ branch: "main", pullRequest: null })), []);
  assert.equal(derivePullRequestSteps(input({ pullRequest: undefined })).length, 0);
});

test("checks verdict", () => {
  assert.equal(summariseChecks([]), "none");
  assert.equal(summariseChecks(["skipping"]), "none");
  assert.equal(summariseChecks(["pass", "fail"]), "failing");
  assert.equal(summariseChecks(["pass", "pending"]), "pending");
  assert.equal(summariseChecks(["pass", "skipping"]), "passed");
});

test("segments carry captions and values; PR segment appears only when known", () => {
  const segments = buildLocationSegments(input({ pullRequest: { ...openPr, isDraft: true } }));
  assert.deepEqual(segments.map((s) => [s.caption, s.value]), [
    ["Project", "Orvlet"],
    ["Workspace", "feature-x"],
    ["Branch · from main", "feature-x"],
    ["Remote", "In sync"],
    ["Pull request", "Draft #7"],
  ]);
  assert.equal(segments[4]?.primary?.id, "ready-for-review");
  assert.equal(buildLocationSegments(input()).some((s) => s.id === "pull-request"), false);
  assert.equal(buildLocationSegments(input({ branch: "main" }))[2]?.caption, "Branch");
});

test("rendered strip shows captions and a step button that carries its id", () => {
  const html = renderToStaticMarkup(
    createElement(LocationStrip, {
      input: input({ remote: { hasRemote: true, published: true, ahead: 2, behind: 0 }, pullRequest: null }),
    }),
  );
  assert.match(html, /Pull request/);
  assert.match(html, /data-location-step="push"[^>]*>Push 2</);
  assert.match(html, /↑2/);
});
