// Run with: pnpm exec tsx --test packages/shared/test/workspace-settle.row2033.test.ts
// Row 2033 (specs/worktrees.md, "Settled shelf"): the shelf rule, activity stamping and coalescing, the
// explicit Settle / Keep active choices, HEAD observation, the idle-days setting and the pull request fact.
import assert from "node:assert/strict";
import test from "node:test";
import { resolveWorktreePreferences } from "../src/git-workflow-settings.ts";
import {
  DEFAULT_SETTLE_IDLE_DAYS,
  backfillActivity,
  decideSettle,
  formatFirstSettleNotice,
  keepWorkspaceActiveRecord,
  normalizeSettleIdleDays,
  observeHead,
  partitionSettled,
  recordActivity,
  reviewFactFromWatches,
  setReviewFact,
  settleIdleDaysToStored,
  settleWorkspaceRecord,
  type WorkspaceSettleRecord,
} from "../src/workspace-settle.ts";

const DAY = 24 * 60 * 60_000;
const NOW = 1_800_000_000_000;

test("row 2033: idle workspaces settle after the chosen days and never when the choice is Never", () => {
  const record: WorkspaceSettleRecord = { lastActiveAt: NOW - 8 * DAY };
  assert.deepEqual(decideSettle({ record, idleDays: 7, now: NOW }), { settled: true, reason: "idle" });
  assert.deepEqual(decideSettle({ record, idleDays: 14, now: NOW }), { settled: false, reason: null });
  assert.deepEqual(decideSettle({ record, idleDays: null, now: NOW }), { settled: false, reason: null });
  for (const days of [1, 3, 7, 14] as const) {
    const edge = { lastActiveAt: NOW - days * DAY };
    assert.equal(decideSettle({ record: edge, idleDays: days, now: NOW }).settled, false, `${days} days exactly is still live`);
    assert.equal(decideSettle({ record: edge, idleDays: days, now: NOW + 1 }).settled, true, `${days} days and a moment is idle`);
  }
  assert.equal(decideSettle({ record: undefined, idleDays: 1, now: NOW }).settled, false, "no facts yet: live");
});

test("row 2033: a merged or closed pull request settles unless newer work exists; an open one does not", () => {
  const ended = (state: "merged" | "closed", activeAt: number | undefined): WorkspaceSettleRecord => ({
    lastActiveAt: activeAt,
    review: { state, changedAt: NOW - DAY },
  });
  assert.deepEqual(decideSettle({ record: ended("merged", NOW - 2 * DAY), idleDays: null, now: NOW }), { settled: true, reason: "merged" });
  assert.deepEqual(decideSettle({ record: ended("closed", NOW - 2 * DAY), idleDays: null, now: NOW }), { settled: true, reason: "closed" });
  assert.equal(decideSettle({ record: ended("merged", NOW - 1000), idleDays: null, now: NOW }).settled, false, "work after the merge keeps it live");
  assert.equal(decideSettle({ record: { review: { state: "merged" } }, idleDays: null, now: NOW }).settled, false, "an incomplete merged fact settles nothing");
  assert.equal(decideSettle({ record: { lastActiveAt: NOW, review: { state: "open" } }, idleDays: 1, now: NOW }).settled, false);
});

test("row 2033: Settle and Keep active override the rules; a running turn and a permanent worktree are never shelved by a rule", () => {
  const stale: WorkspaceSettleRecord = { lastActiveAt: NOW - 30 * DAY, review: { state: "merged", changedAt: NOW - 20 * DAY } };
  assert.equal(decideSettle({ record: keepWorkspaceActiveRecord(stale, NOW), idleDays: 1, now: NOW }).settled, false, "Keep active beats idle and merged");
  const fresh: WorkspaceSettleRecord = { lastActiveAt: NOW };
  assert.deepEqual(decideSettle({ record: settleWorkspaceRecord(fresh, NOW), idleDays: null, now: NOW }), { settled: true, reason: "manual" });
  assert.equal(decideSettle({ record: settleWorkspaceRecord(fresh, NOW), idleDays: null, now: NOW, running: true }).settled, false, "a running turn keeps it live");
  assert.equal(decideSettle({ record: stale, idleDays: 1, now: NOW, running: true }).settled, false);
  assert.equal(decideSettle({ record: stale, idleDays: 1, now: NOW, permanent: true }).settled, false, "a permanent worktree is not shelved by a rule");
  assert.equal(decideSettle({ record: settleWorkspaceRecord(fresh, NOW), idleDays: null, now: NOW, permanent: true }).settled, true, "but Settle works");
});

test("row 2033: activity clears an explicit choice and is coalesced to one stamp per minute", () => {
  const settled = settleWorkspaceRecord({ lastActiveAt: NOW - 1000 }, NOW - 500);
  const after = recordActivity(settled, NOW);
  assert.equal(after.override, undefined, "real work supersedes Settle");
  assert.equal(after.lastActiveAt, NOW);
  const kept = recordActivity(keepWorkspaceActiveRecord({ lastActiveAt: NOW - 1000 }, NOW - 500), NOW);
  assert.equal(kept.override, undefined, "real work supersedes Keep active");

  const first = recordActivity(undefined, NOW);
  assert.equal(first.lastActiveAt, NOW);
  assert.equal(recordActivity(first, NOW + 30_000), first, "within a minute: the same object, no write");
  assert.equal(recordActivity(first, NOW + 60_000).lastActiveAt, NOW + 60_000, "a minute later it is stamped");
  assert.equal(recordActivity(first, NOW - 5_000), first, "an older stamp never moves the clock back");

  const mergedAndShelved: WorkspaceSettleRecord = { lastActiveAt: NOW - 10_000, review: { state: "merged", changedAt: NOW - 5_000 } };
  assert.equal(decideSettle({ record: mergedAndShelved, idleDays: null, now: NOW }).settled, true);
  const revived = recordActivity(mergedAndShelved, NOW);
  assert.equal(revived.lastActiveAt, NOW, "a stamp is never coalesced away while the pull request shelves the row");
  assert.equal(decideSettle({ record: revived, idleDays: null, now: NOW }).settled, false);
});

test("row 2033: backfill only fills a missing stamp, and HEAD moves are activity after the first sight", () => {
  assert.equal(backfillActivity(undefined, 5).lastActiveAt, 5);
  const stamped = { lastActiveAt: 9, override: "settled" as const };
  assert.equal(backfillActivity(stamped, 5), stamped);

  const seeded = observeHead(undefined, "aaa", NOW);
  assert.equal(seeded.headSha, "aaa");
  assert.equal(seeded.lastActiveAt, undefined, "the first sight only seeds");
  assert.equal(observeHead(seeded, "aaa", NOW + DAY), seeded, "the same HEAD is not activity");
  const moved = observeHead(seeded, "bbb", NOW + DAY);
  assert.equal(moved.headSha, "bbb");
  assert.equal(moved.lastActiveAt, NOW + DAY, "a different HEAD is activity");
  assert.equal(observeHead(settleWorkspaceRecord(seeded, NOW), "ccc", NOW + 1).override, undefined, "and clears a choice");
});

test("row 2033: the pull request fact is set and cleared without changing equal facts", () => {
  const a = setReviewFact(undefined, { state: "merged", changedAt: 4 });
  assert.deepEqual(a.review, { state: "merged", changedAt: 4 });
  assert.equal(setReviewFact(a, { state: "merged", changedAt: 4 }), a);
  assert.equal(setReviewFact(a, null).review, undefined);
  assert.equal(setReviewFact({}, null).review, undefined);
  assert.deepEqual(reviewFactFromWatches([]), null);
  assert.deepEqual(reviewFactFromWatches([{ status: "approved" }]), { state: "open" });
  assert.deepEqual(reviewFactFromWatches([{ status: "approved" }, { status: "merged", paused: { reason: "merged", at: 7 } }]), { state: "merged", changedAt: 7 });
  assert.deepEqual(reviewFactFromWatches([{ status: "unknown", paused: { reason: "closed", at: 3 } }, { status: "merged", paused: { reason: "merged", at: 9 } }]), { state: "merged", changedAt: 9 });
  assert.deepEqual(reviewFactFromWatches([{ status: "unknown", paused: { reason: "user", at: 3 } }]), { state: "open" });
});

test("row 2033: the partition keeps each list's order and carries the reason", () => {
  const records: Record<string, WorkspaceSettleRecord> = {
    a: { lastActiveAt: NOW },
    b: { lastActiveAt: NOW - 20 * DAY },
    c: { lastActiveAt: NOW - 2 * DAY, review: { state: "closed", changedAt: NOW - DAY } },
    d: settleWorkspaceRecord({ lastActiveAt: NOW }, NOW),
    e: { lastActiveAt: NOW - DAY },
  };
  const { live, settled } = partitionSettled(["a", "b", "c", "d", "e"], (id) => decideSettle({ record: records[id], idleDays: 7, now: NOW }));
  assert.deepEqual(live, ["a", "e"]);
  assert.deepEqual(settled, [{ item: "b", reason: "idle" }, { item: "c", reason: "closed" }, { item: "d", reason: "manual" }]);
});

test("row 2033: the idle-days setting accepts 1, 3, 7, 14 and Never, reads anything else as the default", () => {
  assert.equal(DEFAULT_SETTLE_IDLE_DAYS, 7);
  assert.equal(normalizeSettleIdleDays(undefined), 7);
  assert.equal(normalizeSettleIdleDays(0), null);
  assert.equal(normalizeSettleIdleDays(null), null);
  for (const days of [1, 3, 7, 14]) assert.equal(normalizeSettleIdleDays(days), days);
  for (const bad of [2, 30, -1, "7", 7.5, NaN]) assert.equal(normalizeSettleIdleDays(bad), 7, String(bad));
  assert.equal(settleIdleDaysToStored(null), 0);
  assert.equal(settleIdleDaysToStored(14), 14);
  assert.equal(resolveWorktreePreferences(undefined).settleIdleDays, 7);
  assert.equal(resolveWorktreePreferences({ workspaceSettleIdleDays: 0 }).settleIdleDays, null);
  assert.equal(resolveWorktreePreferences({ workspaceSettleIdleDays: 3 }).settleIdleDays, 3);
  assert.equal(resolveWorktreePreferences({ workspaceSettleIdleDays: 5 }).settleIdleDays, 7, "an invalid stored value drops to the default");
  assert.equal(resolveWorktreePreferences({ workspaceSettleIdleDays: 5, autoCleanupAfterDays: 9 }).autoCleanupAfterDays, 9, "other fields are kept");
});

test("row 2033: the first-move notice says why, that nothing was deleted and how to undo it", () => {
  assert.match(formatFirstSettleNotice("Orvlet · orvlet/x", "merged", 7), /pull request merged.*Nothing was deleted.*Keep active/u);
  assert.match(formatFirstSettleNotice("w", "idle", 7), /no activity for 7 days/u);
  assert.match(formatFirstSettleNotice("w", "idle", 1), /no activity for 1 day\b/u);
});
