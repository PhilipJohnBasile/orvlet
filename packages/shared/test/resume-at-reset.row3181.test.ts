import assert from "node:assert/strict";
import test from "node:test";
import {
  addScheduledResume, cancelScheduledResume, dueScheduledResumes, limitResetAtMs, planResumeOffer, RESUME_AT_RESET_MAX_OVERDUE_MS, type ScheduledResume,
} from "../src/resume-at-reset.js";
import type { ProviderRateLimitSnapshot } from "../src/provider-rate-limits.js";

const NOW = Date.parse("2026-11-05T12:00:00Z");
const snapshot = (partial: Partial<ProviderRateLimitSnapshot>): ProviderRateLimitSnapshot => ({ providerId: "p", observedAt: "2026-11-05T11:59:00Z", httpStatus: 429, windows: [], ...partial });

test("the reset time is only what the provider reported: Retry-After, else the soonest empty window", () => {
  assert.equal(limitResetAtMs(snapshot({ retryAfterAt: "2026-11-05T12:30:00Z" }), NOW), Date.parse("2026-11-05T12:30:00Z"));
  assert.equal(limitResetAtMs(snapshot({ windows: [
    { name: "5h", remaining: 0, resetAt: "2026-11-05T15:00:00Z" },
    { name: "7d", remaining: 0, resetAt: "2026-11-08T00:00:00Z" },
    { name: "other", remaining: 10, resetAt: "2026-11-05T12:05:00Z" },
  ] }), NOW), Date.parse("2026-11-05T15:00:00Z"));
  assert.equal(limitResetAtMs(snapshot({ windows: [{ name: "5h", remaining: 3, resetAt: "2026-11-05T13:00:00Z" }] }), NOW), undefined, "a window with something left is not a limit");
  assert.equal(limitResetAtMs(snapshot({ retryAfterAt: "2026-11-05T11:00:00Z" }), NOW), undefined, "a past time is not offered");
  assert.equal(limitResetAtMs(undefined, NOW), undefined);
});

test("offers: at-reset when a reset time is known (automatic when the setting says so), manual otherwise, none when not a limit stop", () => {
  const known = NOW + 3_600_000;
  assert.deepEqual(planResumeOffer({ stoppedOnLimit: true, resetAtMs: known, nowMs: NOW, autoResumeDefault: false }), { mode: "at-reset", resumeAt: known, scheduleAutomatically: false });
  assert.deepEqual(planResumeOffer({ stoppedOnLimit: true, resetAtMs: known, nowMs: NOW, autoResumeDefault: true }), { mode: "at-reset", resumeAt: known, scheduleAutomatically: true });
  assert.deepEqual(planResumeOffer({ stoppedOnLimit: true, resetAtMs: undefined, nowMs: NOW, autoResumeDefault: true }), { mode: "manual" });
  assert.deepEqual(planResumeOffer({ stoppedOnLimit: true, resetAtMs: NOW - 1, nowMs: NOW, autoResumeDefault: true }), { mode: "manual" });
  assert.equal(planResumeOffer({ stoppedOnLimit: false, resetAtMs: known, nowMs: NOW, autoResumeDefault: true }), null);
});

test("continuations: one per task, cancelled by stop/send/archive/settle, overdue ones still run, long-overdue ones are dropped", () => {
  const entry = (taskId: string, resumeAt: number, workspaceKey = "remote:ssh:box:/w"): ScheduledResume => ({ workspaceKey, taskId, resumeAt, createdAt: NOW });
  let list: ScheduledResume[] = [];
  list = addScheduledResume(list, entry("a", NOW + 1000));
  list = addScheduledResume(list, entry("a", NOW + 2000));
  list = addScheduledResume(list, entry("a", NOW + 500, "/local/w"));
  assert.equal(list.length, 2, "the same task id under another workspace identity is another task");
  assert.equal(list.find((item) => item.workspaceKey === "remote:ssh:box:/w")!.resumeAt, NOW + 2000, "the newest replaces");
  for (const reason of ["stop", "send", "archive", "settle", "cancel"] as const) {
    assert.deepEqual(cancelScheduledResume(list, { workspaceKey: "remote:ssh:box:/w", taskId: "a" }, reason).map((item) => item.workspaceKey), ["/local/w"], reason);
  }
  const scheduled = [entry("old", NOW - RESUME_AT_RESET_MAX_OVERDUE_MS - 1), entry("overdue", NOW - 60_000), entry("later", NOW + 60_000)];
  const result = dueScheduledResumes(scheduled, NOW);
  assert.deepEqual([result.due.map((item) => item.taskId), result.dropped.map((item) => item.taskId), result.waiting.map((item) => item.taskId)], [["overdue"], ["old"], ["later"]]);
});
