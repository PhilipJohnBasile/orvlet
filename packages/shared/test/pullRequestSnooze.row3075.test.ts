// Run with: pnpm exec tsx --test packages/shared/test/pullRequestSnooze.row3075.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { capturePullRequestSnoozeBaseline, detectPullRequestSnoozeWake } from "../src/pull-request-snooze.js";
import type { PullRequestWatchFacts } from "../src/pull-request-watch.js";

const facts = (over: Partial<PullRequestWatchFacts> = {}): PullRequestWatchFacts => ({
  state: "open", isDraft: false, headSha: "a".repeat(40), baseSha: "b".repeat(40), reviewDecision: null,
  mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", checks: [], reviewCommentIds: [1, 2], fetchedAt: 1, ...over,
});
const check = (name: string, state: "pass" | "fail" | "pending") => ({ name, workflow: "CI", state, link: null, startedAt: null, completedAt: null, description: null });

test("no change keeps the task asleep", () => {
  const baseline = capturePullRequestSnoozeBaseline(facts({ checks: [check("build", "pass")] }))!;
  const wake = detectPullRequestSnoozeWake(baseline, facts({ checks: [check("build", "pass")] }));
  assert.deepEqual(wake, { reasons: [], note: "" });
});

test("each change wakes with a note that names it", () => {
  const baseline = capturePullRequestSnoozeBaseline(facts({ checks: [check("build", "pending")] }))!;
  const cases: Array<[Partial<PullRequestWatchFacts>, string, RegExp]> = [
    [{ reviewDecision: "APPROVED" }, "review", /approved/u],
    [{ reviewDecision: "CHANGES_REQUESTED" }, "review", /changes were requested/iu],
    [{ reviewCommentIds: [1, 2, 3] }, "comment", /1 new review comment\./u],
    [{ checks: [check("build", "fail")] }, "check", /CI \/ build failed/u],
    [{ checks: [check("build", "pass")] }, "check", /passed/u],
    [{ mergeable: "CONFLICTING" }, "conflict", /merge conflict/u],
    [{ state: "merged" }, "merged", /merged/u],
    [{ state: "closed" }, "closed", /closed/u],
  ];
  for (const [change, reason, pattern] of cases) {
    const wake = detectPullRequestSnoozeWake(baseline, facts({ checks: [check("build", "pending")], ...change }));
    assert.ok(wake.reasons.includes(reason as never), `${reason}: ${JSON.stringify(wake)}`);
    assert.match(wake.note, pattern);
  }
});

test("a pending check, an unchanged conflict and the baseline's own comments do not wake", () => {
  const baseline = capturePullRequestSnoozeBaseline(facts({ mergeable: "CONFLICTING", reviewDecision: "APPROVED", checks: [check("build", "fail")] }))!;
  const wake = detectPullRequestSnoozeWake(baseline, facts({ mergeable: "CONFLICTING", reviewDecision: "APPROVED", checks: [check("build", "fail"), check("lint", "pending")] }));
  assert.equal(wake.reasons.length, 0);
  assert.equal(capturePullRequestSnoozeBaseline(null), null);
});

test("plain conversation comments wake a snoozed task, and the baseline's own comments do not", () => {
  const baseline = capturePullRequestSnoozeBaseline(facts({ conversationCommentIds: [10, 11] } as Partial<PullRequestWatchFacts>))!;
  assert.equal(detectPullRequestSnoozeWake(baseline, facts({ conversationCommentIds: [10, 11] } as Partial<PullRequestWatchFacts>)).reasons.length, 0);
  const wake = detectPullRequestSnoozeWake(baseline, facts({ conversationCommentIds: [10, 11, 12] } as Partial<PullRequestWatchFacts>));
  assert.deepEqual(wake.reasons, ["comment"]);
  assert.match(wake.note, /1 new comment\./u);
  // Without a readable baseline for conversation comments nothing is guessed.
  const unknown = capturePullRequestSnoozeBaseline(facts())!;
  assert.equal(detectPullRequestSnoozeWake(unknown, facts({ conversationCommentIds: [1, 2, 3] } as Partial<PullRequestWatchFacts>)).reasons.length, 0);
});
