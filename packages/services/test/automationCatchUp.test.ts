// specs/scheduled-tasks.md "Verification": missed-run decisions, sleep catch-up and daylight saving
// time. Local time is pinned to America/New_York (DST: 2026-03-08 02:00→03:00, 2026-11-01 02:00→01:00).
process.env.TZ = "America/New_York";

import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { OrvletAutomation } from "@orvlet/shared";
import {
  decideMissedAutomationRun,
  latestMissedOccurrence,
  MISFIRE_GRACE_MS,
} from "../src/session/automationCatchUp.js";
import { computeAutomationNextRunAt, computeNextRunAt, computeScheduleRuleNextRunAt } from "../src/session/automationCron.js";
import { AutomationRepo } from "../src/session/automationRepo.js";
import { AutomationService } from "../src/session/automationService.js";

const local = (y: number, mo: number, d: number, h: number, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();
const HOUR = 3_600_000;

function automation(overrides: Partial<OrvletAutomation> = {}): OrvletAutomation {
  return {
    automationId: "automation-1",
    title: "Hourly",
    cronExpr: "0 * * * *",
    prompt: "check",
    workspaceKey: "/w",
    workspacePath: "/w",
    locationKind: "local",
    recurring: true,
    runCount: 0,
    enabled: true,
    lifecycleStatus: "active",
    dispatchStatus: "claimed",
    dispatchAttempts: 0,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

test("an occurrence within the grace window is late, not missed; a retry is never missed", () => {
  const now = local(2026, 9, 26, 11, 3);
  assert.deepEqual(decideMissedAutomationRun(automation({ nextRunAt: local(2026, 9, 26, 11) }), now), { kind: "dispatch" });
  const longAgo = local(2026, 9, 26, 8);
  assert.deepEqual(decideMissedAutomationRun(automation({ nextRunAt: longAgo, dispatchAttempts: 2 }), now), { kind: "dispatch" });
  assert.equal(MISFIRE_GRACE_MS, 5 * 60_000);
});

test("run-once (the default) runs once for the most recent missed occurrence after sleep", () => {
  // Asleep from before 08:00 until 11:30: four hourly occurrences were missed, one run happens.
  const decision = decideMissedAutomationRun(automation({ nextRunAt: local(2026, 9, 26, 8) }), local(2026, 9, 26, 11, 30));
  assert.deepEqual(decision, { kind: "catch-up", scheduledAt: local(2026, 9, 26, 11) });
  assert.equal(latestMissedOccurrence(automation(), local(2026, 9, 26, 8), local(2026, 9, 26, 8, 30)), local(2026, 9, 26, 8));
});

test("skip and ask record the miss and move to the next occurrence from now; ask marks the latest miss", () => {
  const now = local(2026, 9, 26, 11, 30);
  const missedAt = local(2026, 9, 26, 8);
  assert.deepEqual(decideMissedAutomationRun(automation({ nextRunAt: missedAt, catchUpPolicy: "skip" }), now), {
    kind: "skip",
    scheduledAt: missedAt,
    nextRunAt: local(2026, 9, 26, 12),
    finalize: false,
    markMissed: false,
    missedRunAt: null,
  });
  // Asleep from before 08:00 until 11:30: history records the first miss (08:00), the notice shows
  // the most recent one (11:00).
  assert.deepEqual(decideMissedAutomationRun(automation({ nextRunAt: missedAt, catchUpPolicy: "ask" }), now), {
    kind: "skip",
    scheduledAt: missedAt,
    nextRunAt: local(2026, 9, 26, 12),
    finalize: false,
    markMissed: true,
    missedRunAt: local(2026, 9, 26, 11),
  });
});

test("a missed one-shot is finalized by skip and ask, and run by run-once", () => {
  const oneShot = { recurring: false, maxRuns: 1, cronExpr: "0 8 26 9 *", nextRunAt: local(2026, 9, 26, 8) };
  const now = local(2026, 9, 26, 11);
  const skip = decideMissedAutomationRun(automation({ ...oneShot, catchUpPolicy: "skip" }), now);
  assert.deepEqual(skip, {
    kind: "skip", scheduledAt: local(2026, 9, 26, 8), nextRunAt: null, finalize: true, markMissed: false, missedRunAt: null,
  });
  const ask = decideMissedAutomationRun(automation({ ...oneShot, catchUpPolicy: "ask" }), now);
  assert.deepEqual(ask, {
    kind: "skip", scheduledAt: local(2026, 9, 26, 8), nextRunAt: null, finalize: true, markMissed: true,
    missedRunAt: local(2026, 9, 26, 8),
  });
  assert.deepEqual(decideMissedAutomationRun(automation(oneShot), now), { kind: "catch-up", scheduledAt: local(2026, 9, 26, 8) });
});

test("daylight saving: a daily 02:30 run happens once on the spring-forward day, after the gap", () => {
  const cronNext = computeNextRunAt("30 2 * * *", local(2026, 3, 7, 3));
  assert.ok(cronNext !== null);
  const next = new Date(cronNext);
  assert.equal(next.getDate(), 8, "still runs on March 8");
  assert.deepEqual([next.getHours(), next.getMinutes()], [3, 30], `runs at 03:30 after the gap, got ${next.toString()}`);
  const after = computeNextRunAt("30 2 * * *", cronNext);
  assert.equal(new Date(after!).getDate(), 9, "exactly once on March 8");

  const rule = { unit: "daily" as const, interval: 1, hour: 2, minute: 30, anchorAt: local(2026, 3, 1, 0) };
  const ruleNext = computeScheduleRuleNextRunAt(rule, local(2026, 3, 7, 3));
  assert.equal(new Date(ruleNext!).getDate(), 8);
  assert.equal(new Date(ruleNext!).getHours(), 3, "02:30 does not exist; the rule runs at 03:30");
  assert.equal(new Date(computeScheduleRuleNextRunAt(rule, ruleNext!)!).getDate(), 9);
});

test("daylight saving: the repeated hour on fall-back day runs a daily 01:30 schedule once", () => {
  const first = computeNextRunAt("30 1 * * *", local(2026, 10, 31, 12));
  assert.equal(new Date(first!).getDate(), 1);
  assert.equal(new Date(first!).getHours(), 1);
  const second = computeNextRunAt("30 1 * * *", first!);
  assert.equal(new Date(second!).getDate(), 2, "not again one hour later in the repeated hour");

  const rule = { unit: "daily" as const, interval: 1, hour: 1, minute: 30, anchorAt: local(2026, 10, 1, 0) };
  const ruleFirst = computeScheduleRuleNextRunAt(rule, local(2026, 10, 31, 12));
  assert.equal(new Date(ruleFirst!).getDate(), 1);
  assert.equal(new Date(computeScheduleRuleNextRunAt(rule, ruleFirst!)!).getDate(), 2);
});

test("daylight saving: an every-N-minutes rule keeps elapsed spacing across the change", () => {
  const anchorAt = local(2026, 3, 8, 1, 0);
  const rule = { unit: "minute" as const, interval: 60, hour: 1, minute: 0, anchorAt };
  const next = computeScheduleRuleNextRunAt(rule, anchorAt + 1);
  assert.equal(next! - anchorAt, HOUR);
  assert.equal(new Date(next!).getHours(), 3, "wall clock jumps, elapsed time does not");
  assert.equal(computeAutomationNextRunAt({ cronExpr: "*/60 * * * *", scheduleRule: rule }, next!)! - next!, HOUR);
});

test("migration 0009 stores the policy and the missed marker; dispatch and Dismiss clear it", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-catch-up-test-")));
  const repo = new AutomationRepo(join(dir, "tasks-index.sqlite"));
  const service = new AutomationService(repo);
  try {
    const created = await service.create({
      title: "Nightly",
      cronExpr: "0 3 * * *",
      prompt: "report",
      workspacePath: dir,
      recurring: true,
      catchUpPolicy: "ask",
    });
    assert.equal(created.catchUpPolicy, "ask");
    assert.equal(created.missedRunAt, undefined);
    const defaulted = await service.create({ title: "Default", cronExpr: "0 4 * * *", prompt: "x", workspacePath: dir, recurring: true });
    assert.equal(defaulted.catchUpPolicy, undefined, "absent means run-once");
    await assert.rejects(service.update(created.automationId, { catchUpPolicy: "later" as never }), /missed-run policy/);

    const missedAt = local(2026, 9, 26, 3);
    await repo.skipAndReschedule({
      automationId: created.automationId,
      runId: `${created.automationId}:${missedAt}`,
      workspaceKey: created.workspaceKey,
      scheduledAt: missedAt,
      reason: "Missed: this Mac was asleep or Orvlet was closed",
      nextRunAt: local(2026, 9, 27, 3),
      markMissed: true,
    });
    const marked = await repo.get(created.automationId);
    assert.equal(marked?.missedRunAt, missedAt);
    assert.equal(marked?.nextRunAt, local(2026, 9, 27, 3));
    const [run] = await repo.listRuns(created.automationId);
    assert.equal(run?.dispatchStatus, "skipped");
    assert.equal(run?.error, "Missed: this Mac was asleep or Orvlet was closed");

    // A later miss while the notice is shown moves it to that (most recent) missed time.
    const laterMissedAt = local(2026, 9, 28, 3);
    await repo.skipAndReschedule({
      automationId: created.automationId,
      runId: `${created.automationId}:${local(2026, 9, 27, 3)}`,
      workspaceKey: created.workspaceKey,
      scheduledAt: local(2026, 9, 27, 3),
      reason: "Missed: this Mac was asleep or Orvlet was closed",
      nextRunAt: local(2026, 9, 29, 3),
      markMissed: true,
      missedRunAt: laterMissedAt,
    });
    assert.equal((await repo.get(created.automationId))?.missedRunAt, laterMissedAt);

    // Run now clears the notice only when its run is dispatched: a claim whose dispatch fails keeps it.
    const claimed = await repo.runNow(created.automationId, { now: Date.now() }, created.workspaceKey);
    assert.ok(claimed);
    assert.equal((await repo.get(created.automationId))?.missedRunAt, laterMissedAt);
    await repo.markManualRunDispatched({ runId: claimed.run.runId, dispatchedAt: Date.now() });
    assert.equal((await repo.get(created.automationId))?.missedRunAt, undefined);
    await repo.skipAndReschedule({
      automationId: created.automationId,
      runId: `${created.automationId}:${laterMissedAt}`,
      workspaceKey: created.workspaceKey,
      scheduledAt: laterMissedAt,
      reason: "Missed: this Mac was asleep or Orvlet was closed",
      nextRunAt: local(2026, 9, 30, 3),
      markMissed: true,
    });
    assert.equal((await repo.get(created.automationId))?.missedRunAt, laterMissedAt);

    const dismissed = await service.update(created.automationId, { missedRunAt: null });
    assert.equal(dismissed?.missedRunAt, undefined);
    const switched = await service.update(created.automationId, { catchUpPolicy: "skip" });
    assert.equal(switched?.catchUpPolicy, "skip");

    await repo.skipAndReschedule({
      automationId: created.automationId,
      runId: `${created.automationId}:${missedAt + 1}`,
      workspaceKey: created.workspaceKey,
      scheduledAt: missedAt + 1,
      reason: "Missed",
      nextRunAt: local(2026, 9, 27, 3),
      markMissed: true,
    });
    await repo.markDispatched(created.automationId, { dispatchedAt: Date.now(), nextRunAt: local(2026, 9, 28, 3) });
    assert.equal((await repo.get(created.automationId))?.missedRunAt, undefined, "a dispatched run clears the notice");
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a deferred occurrence is moved, not recorded; its retry is dispatched, not missed (specs/dots.md)", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-defer-test-")));
  const repo = new AutomationRepo(join(dir, "tasks-index.sqlite"));
  const service = new AutomationService(repo);
  try {
    const created = await service.create({
      title: "Research",
      cronExpr: "0 3 * * *",
      prompt: "research",
      workspacePath: dir,
      recurring: true,
      catchUpPolicy: "skip",
    });
    const due = created.nextRunAt!;
    const [claimed] = await repo.claimDue(due);
    assert.equal(claimed?.automationId, created.automationId);
    const runId = `${created.automationId}:${due}`;
    await repo.upsertRunClaimed({ runId, automationId: created.automationId, workspaceKey: created.workspaceKey, scheduledAt: due, trigger: "schedule" });
    const retryAt = due + 5 * 60_000;
    await repo.deferClaimedRun({ automationId: created.automationId, runId, nextRunAt: retryAt });
    const moved = await repo.get(created.automationId);
    assert.equal(moved?.nextRunAt, retryAt);
    assert.equal(moved?.dispatchAttempts, 0);
    assert.equal(moved?.enabled, true);
    assert.deepEqual(await repo.listRuns(created.automationId), [], "no run, miss or failure recorded");
    assert.deepEqual(await repo.claimDue(retryAt - 1), [], "not before retryAt");
    // One minute after retryAt: claimed again and dispatched, not treated as a missed occurrence.
    const [again] = await repo.claimDue(retryAt + 60_000);
    assert.equal(again?.automationId, created.automationId);
    assert.deepEqual(decideMissedAutomationRun(again!, retryAt + 60_000), { kind: "dispatch" });
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
});
