// specs/pull-request-watch.md "Derived status" and specs/automation-triggers.md file matching.
import assert from "node:assert/strict";
import test from "node:test";
import {
  derivePullRequestWatchStatus,
  pullRequestCiSignature,
  type PullRequestWatchFacts,
} from "../packages/shared/src/pull-request-watch.ts";
import {
  globToRegExp,
  isIgnoredChangedPath,
  matchesFileChangedTrigger,
  normalizeAutomationEventTrigger,
} from "../packages/shared/src/automation-event-trigger.ts";
import { parseAutomationRunId } from "../packages/shared/src/automation-types.ts";

function facts(overrides: Partial<PullRequestWatchFacts> = {}): PullRequestWatchFacts {
  return {
    state: "open",
    isDraft: false,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    reviewDecision: "REVIEW_REQUIRED",
    mergeable: "MERGEABLE",
    mergeStateStatus: "BLOCKED",
    checks: [{ name: "build", workflow: "CI", state: "pass", link: null, startedAt: null, completedAt: null, description: null }],
    reviewCommentIds: [],
    fetchedAt: 1,
    ...overrides,
  };
}

const check = (name: string, state: "pass" | "fail" | "pending") => ({
  name,
  workflow: "CI",
  state,
  link: null,
  startedAt: null,
  completedAt: null,
  description: null,
});

test("derived pull request status follows the precedence table", () => {
  assert.equal(derivePullRequestWatchStatus(null), "unknown");
  assert.equal(derivePullRequestWatchStatus(facts({ state: "merged" })), "merged");
  assert.equal(derivePullRequestWatchStatus(facts({ state: "closed" })), "closed");
  assert.equal(
    derivePullRequestWatchStatus(facts({ checks: [check("a", "fail")], mergeable: "CONFLICTING" })),
    "ci-failing",
  );
  assert.equal(derivePullRequestWatchStatus(facts({ mergeable: "CONFLICTING" })), "conflicts");
  assert.equal(
    derivePullRequestWatchStatus(facts({ reviewDecision: "CHANGES_REQUESTED", checks: [check("a", "pending")] })),
    "changes-requested",
  );
  assert.equal(derivePullRequestWatchStatus(facts({ checks: [check("a", "pending")] })), "checks-pending");
  assert.equal(
    derivePullRequestWatchStatus(facts({ reviewDecision: "APPROVED", mergeStateStatus: "CLEAN" })),
    "mergeable",
  );
  assert.equal(
    derivePullRequestWatchStatus(facts({ reviewDecision: null, mergeStateStatus: "CLEAN" })),
    "mergeable",
    "no review required",
  );
  assert.equal(
    derivePullRequestWatchStatus(facts({ reviewDecision: "APPROVED", mergeStateStatus: "CLEAN", isDraft: true })),
    "approved",
    "a draft is never ready to merge",
  );
  assert.equal(derivePullRequestWatchStatus(facts({ reviewDecision: "APPROVED" })), "approved");
  assert.equal(derivePullRequestWatchStatus(facts()), "review-pending");
});

test("the CI signature depends on the head and the sorted failing checks", () => {
  assert.equal(pullRequestCiSignature(facts()), null);
  const one = pullRequestCiSignature(facts({ checks: [check("b", "fail"), check("a", "fail")] }));
  const two = pullRequestCiSignature(facts({ checks: [check("a", "fail"), check("b", "fail")] }));
  assert.equal(one, two);
  assert.notEqual(one, pullRequestCiSignature(facts({ headSha: "c".repeat(40), checks: [check("a", "fail"), check("b", "fail")] })));
});

test("file-changed globs, ignored folders and validation", () => {
  assert.ok(matchesFileChangedTrigger("src/a.ts", "src/**/*.ts"));
  assert.ok(matchesFileChangedTrigger("src/deep/x/a.ts", "src/**/*.ts"));
  assert.ok(!matchesFileChangedTrigger("lib/a.ts", "src/**/*.ts"));
  assert.ok(matchesFileChangedTrigger("README.md", "**/*"));
  assert.ok(matchesFileChangedTrigger("docs/guide.md", "docs/*.md"));
  assert.ok(!matchesFileChangedTrigger("docs/a/guide.md", "docs/*.md"));
  assert.ok(matchesFileChangedTrigger("a1.txt", "a?.txt"));
  assert.ok(!matchesFileChangedTrigger(".git/index", "**/*"));
  assert.ok(!matchesFileChangedTrigger("packages/ui/node_modules/x/index.js", "**/*"));
  assert.ok(!matchesFileChangedTrigger("dist/app.js", "**/*.js"));
  assert.ok(isIgnoredChangedPath("a/.orvlet/state.json"));
  assert.equal(globToRegExp("a.b").test("axb"), false, "dots are literal");

  assert.deepEqual(normalizeAutomationEventTrigger({ kind: "file-changed" }), {
    kind: "file-changed",
    glob: "**/*",
    debounceSeconds: 5,
  });
  assert.deepEqual(normalizeAutomationEventTrigger({ kind: "review-submitted", glob: "x" }), {
    kind: "review-submitted",
  });
  assert.throws(() => normalizeAutomationEventTrigger({ kind: "file-changed", glob: "../x" }), /'\.\.'/);
  assert.throws(() => normalizeAutomationEventTrigger({ kind: "file-changed", glob: "/etc/*" }), /relative/);
  assert.throws(
    () => normalizeAutomationEventTrigger({ kind: "file-changed", debounceSeconds: 0 }),
    /Wait for quiet/,
  );
  assert.throws(() => normalizeAutomationEventTrigger({ kind: "cron" }), /not supported/);
});

test("event run ids parse as immediate runs", () => {
  assert.deepEqual(parseAutomationRunId("auto-1:event:1234"), {
    automationId: "auto-1",
    trigger: "manual",
    event: true,
  });
  assert.equal(parseAutomationRunId("auto-1:event:"), null);
  assert.equal(parseAutomationRunId("auto-1:manual:x")?.trigger, "manual");
  assert.equal(parseAutomationRunId("auto-1:1700000000000")?.trigger, "schedule");
});
