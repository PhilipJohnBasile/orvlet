import * as webhookSecretBridgeModule from "../packages/desktop/src/scheduler/automationWebhookSecretBridge.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import test from "node:test";
import ts from "typescript";
import {
  AUTOMATION_BUDGET_UNREADABLE_ERROR,
  AUTOMATION_CONCURRENCY_LIMIT_REASON,
  AUTOMATION_PREVIOUS_RUN_STILL_GOING_REASON,
  AUTOMATION_MISSED_ASLEEP_REASON,
  AUTOMATION_MISSED_EXPIRED_REASON,
  AUTOMATION_MISSED_REMOTE_REASON,
  automationTriggerForcesAskMode,
  isImmediateAutomationTrigger,
  parseAutomationRunId,
  resolveWorkspaceKey,
} from "../packages/shared/src/index.ts";
import {
  computeAutomationNextRunAt,
  isOneShotAutomation,
} from "../packages/services/src/session/automationCron.ts";
import { decideMissedAutomationRun } from "../packages/services/src/session/automationCatchUp.ts";
import { decideOverlapSkip } from "../packages/services/src/session/automationOverlap.ts";
import { COMMENT_COMMAND_TASK_MODE } from "../packages/services/src/session/automationEventTriggerRules.ts";
import { automationEventTaskTitle } from "../packages/services/src/session/automationEventMonitor.ts";
import type { SchedulerToMainMessage } from "../packages/desktop/src/scheduler/schedulerProtocol.ts";
import * as nextRunModule from "../packages/desktop/src/scheduler/nextRun.ts";
import * as idleTaskSchedulingModule from "../packages/desktop/src/scheduler/idleTaskScheduling.ts";

test("the real scheduler settles missed and dispatched automations using its imported schedule helpers", async () => {
  const now = Date.parse("2026-09-24T12:00:00Z");
  const automation = (automationId: string, recurring: boolean, nextRunAt: number) => ({
    automationId, recurring, nextRunAt, maxRuns: recurring ? null : 1,
    dispatchAttempts: 0, retryAt: null, cronExpr: "* * * * *", scheduleRule: null,
    workspacePath: "/synthetic/workspace", workspaceIdentity: "remote:qa-workspace",
    prompt: "Synthetic scheduler regression",
  });
  // specs/scheduled-tasks.md: "skip" and "ask" record the miss; the default (run-once) catches up once.
  const automations = [
    { ...automation("missed-once", false, now - 6 * 60_000), catchUpPolicy: "skip" },
    { ...automation("missed-recurring", true, now - 6 * 60_000), catchUpPolicy: "ask" },
    // Bound to an existing task (a heartbeat on that thread): the request carries the binding.
    { ...automation("successful", true, now), targetTaskId: "qa-existing-task" },
    automation("failed", true, now),
    { ...automation("caught-up", true, now - 90 * 60_000), title: "Caught up task" },
    // specs/scheduled-tasks.md: a monthly run missed 23 days ago is past the seven-day window.
    { ...automation("expired-monthly", true, new Date(2026, 8, 1, 0, 0).getTime()), cronExpr: "0 0 1 * *" },
    automation("remote-missed", true, now),
    // Bot research while the user is working: the Host defers it (specs/dots.md).
    automation("deferred-research", true, now),
    // A stored budget that cannot be read: never dispatched (fail closed).
    { ...automation("damaged-budget", true, now), budgetUnreadable: true },
  ];
  const messages: SchedulerToMainMessage[] = [];
  const skipped: Array<{
    automationId: string; finalize: boolean; nextRunAt: number | null; workspaceKey: string;
    reason: string; markMissed?: boolean; missedRunAt?: number | null; runId: string;
  }> = [];
  const deferred: Array<{ automationId: string; runId: string; nextRunAt: number }> = [];
  const settled: Array<{ automationId: string; nextRunAt: number | null; failed?: boolean; kind?: string; error?: string }> = [];
  let messageHandler: ((event: { data: unknown }) => void) | undefined;
  let claimed = false;
  let initialTickComplete!: () => void;
  const ready = new Promise<void>((resolve) => { initialTickComplete = resolve; });
  const completions = new Map<string, () => void>();

  class TestAutomationRepo {
    async ensureReady() {}
    async claimDue() {
      if (claimed) return [];
      claimed = true;
      return automations;
    }
    async claimManualRuns() { initialTickComplete(); return []; }
    async listEventAutomations() { return []; }
    async list() { return []; }
    async skipAndReschedule(input: (typeof skipped)[number]) {
      skipped.push(input);
      completions.get(input.automationId)?.();
    }
    async deferClaimedRun(input: { automationId: string; runId: string; nextRunAt: number }) {
      deferred.push(input);
      completions.get(input.automationId)?.();
    }
    async upsertRunClaimed() {}
    async getRun() { return null; }
    async getContextOperation() { return null; }
    async countGoingRuns() { return 0; }
    async markRunDispatch() {}
    async get(id: string) { return automations.find((entry) => entry.automationId === id) ?? null; }
    async markDispatched(automationId: string, input: { nextRunAt: number | null }) {
      settled.push({ automationId, ...input });
      completions.get(automationId)?.();
    }
    async markDispatchFailed(automationId: string, input: { nextRunAt: number | null; kind: string; error: string }) {
      settled.push({ automationId, ...input, failed: true });
      completions.get(automationId)?.();
    }
  }

  const source = await readFile(new URL("../packages/desktop/src/scheduler/index.ts", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  runInNewContext(compiled, {
    exports: {},
    require: (name: string) => {
      if (name === "@orvlet/shared" || name.startsWith("@orvlet/shared/automation-") || name === "@orvlet/shared/workspace-key" || name === "@orvlet/shared/idle-time-tasks") {
        return {
          AUTOMATION_BUDGET_UNREADABLE_ERROR, AUTOMATION_MISSED_ASLEEP_REASON, AUTOMATION_MISSED_EXPIRED_REASON, AUTOMATION_MISSED_REMOTE_REASON,
          automationTriggerForcesAskMode, isImmediateAutomationTrigger, parseAutomationRunId, resolveWorkspaceKey,
        };
      }
      if (name === "@orvlet/services/node" || name === "@orvlet/services/automation-scheduler") return {
        AutomationRepo: TestAutomationRepo, computeAutomationNextRunAt, decideMissedAutomationRun, decideOverlapSkip, isOneShotAutomation,
        resolveAutomationRunPrompt: async (automation: { prompt: string }) => automation.prompt,
        // Event triggers (specs/automation-triggers.md) are covered by automationEventTriggers.test.ts.
        createAutomationEventMonitor: () => ({ sync: async () => {}, dispose() {} }),
        createGitHubService: () => ({}),
        // GitHub comment triggers (specs/automation-triggers.md) are covered by automationCommentTriggers.test.ts.
        createCliCommentSource: () => ({}),
        COMMENT_COMMAND_TASK_MODE, automationEventTaskTitle,
        createPullRequestWatchStore: () => ({ read: async () => ({ settings: { pollIntervalSeconds: 60 } }) }),
      };
      if (name === "./contextOperationRecovery.js") return { readContextRecovery: async () => null };
      if (name === "./automationWebhookSecretBridge.js") return webhookSecretBridgeModule;
      if (name === "./nextRun.js") return nextRunModule;
      if (name === "./idleTaskScheduling.js") return idleTaskSchedulingModule;
      if (name === "./manualClaimRelease.js") return {
        settleManualClaimForDispatchResult: () => { throw new Error("Unexpected manual-run branch"); },
      };
      throw new Error(`Unexpected scheduler dependency: ${name}`);
    },
    Date: class extends Date { static override now() { return now; } },
    setInterval: () => 1,
    clearInterval: () => {},
    process: {
      parentPort: {
        on: (name: string, callback: typeof messageHandler) => {
          assert.equal(name, "message"); messageHandler = callback;
        },
        postMessage: (message: SchedulerToMainMessage) => messages.push(message),
      },
      exit: (code: number) => { throw new Error(`Unexpected scheduler exit: ${code}`); },
    },
  });

  await ready;
  // The expired monthly run is discarded: skipped with its own reason, next run from now, no dispatch.
  const expired = skipped.find((entry) => entry.automationId === "expired-monthly");
  assert.ok(expired, "the expired occurrence is recorded as skipped");
  assert.equal(expired.reason, AUTOMATION_MISSED_EXPIRED_REASON);
  assert.equal(expired.finalize, false);
  assert.equal(expired.markMissed, false);
  assert.equal(expired.nextRunAt, new Date(2026, 9, 1, 0, 0).getTime());
  skipped.splice(skipped.indexOf(expired), 1);
  // Exactly one catch-up notice, for the run-once catch-up run.
  assert.deepEqual(
    JSON.parse(JSON.stringify(messages.filter((message) => message.type === "scheduler-catch-up-started"))),
    [{ type: "scheduler-catch-up-started", automationId: "caught-up", title: "Caught up task", scheduledAt: now }],
  );
  assert.equal(skipped.length, 2);
  assert.equal(skipped[0]!.automationId, "missed-once");
  assert.equal(skipped[0]!.finalize, true);
  assert.equal(skipped[0]!.nextRunAt, null);
  assert.equal(skipped[0]!.reason, AUTOMATION_MISSED_ASLEEP_REASON);
  assert.equal(skipped[0]!.markMissed, false);
  assert.equal(skipped[1]!.automationId, "missed-recurring");
  assert.equal(skipped[1]!.finalize, false);
  assert.equal(skipped[1]!.nextRunAt, now + 60_000);
  assert.equal(skipped[1]!.workspaceKey, "remote:qa-workspace");
  assert.equal(skipped[1]!.markMissed, true);
  // "Ask me" shows the most recent missed occurrence, not the first one.
  assert.equal(skipped[1]!.missedRunAt, now);
  assert.equal(skipped[0]!.missedRunAt, null);
  const dispatches = messages.filter((message) => message.type === "cron-dispatch-request");
  assert.deepEqual(dispatches.map((message) => message.automationId), ["successful", "failed", "caught-up", "remote-missed", "deferred-research"]);
  assert.equal(dispatches[0]!.type === "cron-dispatch-request" && dispatches[0]!.targetTaskId, "qa-existing-task");
  assert.equal(dispatches.filter((message) => message.type === "cron-dispatch-request" && message.targetTaskId).length, 1);
  // Asleep for 90 minutes on an every-minute schedule: one catch-up run for the latest occurrence.
  assert.equal(dispatches[2]!.runId, `caught-up:${now}`);
  assert.ok(messageHandler);
  for (const dispatch of dispatches) {
    const completion = new Promise<void>((resolve) => { completions.set(dispatch.automationId, resolve); });
    const remote = dispatch.automationId === "remote-missed";
    if (dispatch.automationId === "deferred-research") {
      messageHandler({ data: {
        type: "cron-dispatch-result", runId: dispatch.runId, ok: false,
        failureKind: "deferred", retryAt: now + 300_000, error: "Research waits while a task is running.",
      } });
      await completion;
      continue;
    }
    messageHandler({ data: {
      type: "cron-dispatch-result", runId: dispatch.runId,
      ok: dispatch.automationId === "successful" || dispatch.automationId === "caught-up", sessionId: "qa-session",
      failureKind: remote ? "missed" : "transient",
      error: remote ? "The remote host is not connected." : "Synthetic dispatch failure",
    } });
    await completion;
  }
  assert.deepEqual(settled.map(({ automationId, nextRunAt, failed }) => ({ automationId, nextRunAt, failed })), [
    { automationId: "damaged-budget", nextRunAt: now + 60_000, failed: true },
    { automationId: "successful", nextRunAt: now + 60_000, failed: undefined },
    { automationId: "failed", nextRunAt: now + 60_000, failed: true },
    { automationId: "caught-up", nextRunAt: now + 60_000, failed: undefined },
  ]);
  // A deferred research run moves to retryAt: no run, miss or failure is recorded.
  // The Host's reason travels along; the repository stores it only for idle-time tasks (specs/idle-time-tasks.md).
  assert.deepEqual(JSON.parse(JSON.stringify(deferred)), [{ automationId: "deferred-research", runId: `deferred-research:${now}`, nextRunAt: now + 300_000, waitReason: "Research waits while a task is running." }]);
  assert.equal(skipped.some((entry) => entry.automationId === "deferred-research"), false);
  // A remote workspace whose Host is not connected is recorded as missed, not retried.
  const remoteMiss = skipped.find((entry) => entry.automationId === "remote-missed");
  assert.equal(remoteMiss?.reason, AUTOMATION_MISSED_REMOTE_REASON);
  assert.equal(remoteMiss?.nextRunAt, now + 60_000);
  assert.equal(remoteMiss?.finalize, false);
  assert.equal(settled[0]!.kind, "permanent");
  assert.equal(settled[0]!.error, AUTOMATION_BUDGET_UNREADABLE_ERROR);
  assert.equal(messages.some((message) => message.type === "scheduler-log" && message.level === "error"), false);
});

test("a dispatch that throws is settled as failed and the rest of the tick still runs", async () => {
  const now = Date.parse("2026-09-24T12:00:00Z");
  const base = {
    recurring: true, maxRuns: null, dispatchAttempts: 0, retryAt: null, cronExpr: "* * * * *", scheduleRule: null,
    workspacePath: "/synthetic/workspace", workspaceKey: "/synthetic/workspace", prompt: "Synthetic", nextRunAt: now,
  };
  const failedScheduled: Array<{ automationId: string; kind: string; error: string }> = [];
  const failedRuns: Array<{ runId: string; dispatchStatus: string }> = [];
  const released: string[] = [];
  const logs: SchedulerToMainMessage[] = [];
  let done!: () => void;
  const finished = new Promise<void>((resolve) => { done = resolve; });
  let claimed = false;
  class ThrowingRepo {
    async ensureReady() {}
    async claimDue() {
      if (claimed) return [];
      claimed = true;
      return [
        // A missed run-once automation whose stored schedule no longer parses (a damaged or legacy row).
        { ...base, automationId: "broken-schedule", recurring: false, maxRuns: 1, cronExpr: "not a cron", nextRunAt: now - 30 * 60_000 },
        { ...base, automationId: "scheduled-a" },
        { ...base, automationId: "scheduled-b" },
      ];
    }
    async claimManualRuns() {
      return [{ automation: { ...base, automationId: "manual" }, run: { runId: "manual:run-1" } }];
    }
    async listEventAutomations() { return []; }
    async list() { return []; }
    async upsertRunClaimed() {}
    async getRun() { return null; }
    async getContextOperation() { return null; }
    async countGoingRuns() { return 0; }
    async markDispatchFailed(automationId: string, input: { kind: string; error: string }) {
      failedScheduled.push({ automationId, kind: input.kind, error: input.error });
    }
    async markRunDispatch(input: { runId: string; dispatchStatus: string }) { failedRuns.push(input); }
    async releaseManualClaim(automationId: string) { released.push(automationId); done(); }
  }
  const source = await readFile(new URL("../packages/desktop/src/scheduler/index.ts", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  runInNewContext(compiled, {
    exports: {},
    require: (name: string) => {
      if (name === "@orvlet/shared" || name.startsWith("@orvlet/shared/automation-") || name === "@orvlet/shared/workspace-key" || name === "@orvlet/shared/idle-time-tasks") {
        return {
          AUTOMATION_BUDGET_UNREADABLE_ERROR, AUTOMATION_MISSED_ASLEEP_REASON, AUTOMATION_MISSED_REMOTE_REASON,
          isImmediateAutomationTrigger, parseAutomationRunId, resolveWorkspaceKey,
          // Preparing every dispatch throws.
          automationTriggerForcesAskMode: () => { throw new Error("synthetic dispatch failure"); },
        };
      }
      if (name === "@orvlet/services/node" || name === "@orvlet/services/automation-scheduler") return {
        AutomationRepo: ThrowingRepo, computeAutomationNextRunAt, decideMissedAutomationRun, decideOverlapSkip, isOneShotAutomation,
        resolveAutomationRunPrompt: async (automation: { prompt: string }) => automation.prompt,
        createAutomationEventMonitor: () => ({ sync: async () => {}, dispose() {} }),
        createGitHubService: () => ({}),
        createCliCommentSource: () => ({}),
        COMMENT_COMMAND_TASK_MODE, automationEventTaskTitle,
        createPullRequestWatchStore: () => ({ read: async () => ({ settings: { pollIntervalSeconds: 60 } }) }),
      };
      if (name === "./contextOperationRecovery.js") return { readContextRecovery: async () => null };
      if (name === "./automationWebhookSecretBridge.js") return webhookSecretBridgeModule;
      if (name === "./nextRun.js") return nextRunModule;
      if (name === "./idleTaskScheduling.js") return idleTaskSchedulingModule;
      if (name === "./manualClaimRelease.js") return { settleManualClaimForDispatchResult: async () => {} };
      throw new Error(`Unexpected scheduler dependency: ${name}`);
    },
    Date: class extends Date { static override now() { return now; } },
    setInterval: () => 1,
    clearInterval: () => {},
    process: {
      parentPort: { on: () => {}, postMessage: (message: SchedulerToMainMessage) => logs.push(message) },
      exit: (code: number) => { throw new Error(`Unexpected scheduler exit: ${code}`); },
    },
  });
  await finished;
  // Both scheduled runs were recorded as failed and their automations settled (the first failure did
  // not stop the second), and the manual run was still claimed, recorded as failed and released.
  // The damaged row fails for good instead of aborting the tick.
  assert.deepEqual(failedScheduled.map((entry) => [entry.automationId, entry.kind]), [
    ["broken-schedule", "permanent"],
    ["scheduled-a", "transient"],
    ["scheduled-b", "transient"],
  ]);
  assert.match(failedScheduled[1]!.error, /synthetic dispatch failure/u);
  // (Objects from the scheduler's own realm are compared by value.)
  assert.deepEqual(JSON.parse(JSON.stringify(failedRuns.map(({ runId, dispatchStatus }) => ({ runId, dispatchStatus })))), [
    { runId: `scheduled-a:${now}`, dispatchStatus: "failed_to_dispatch" },
    { runId: `scheduled-b:${now}`, dispatchStatus: "failed_to_dispatch" },
    { runId: "manual:run-1", dispatchStatus: "failed_to_dispatch" },
  ]);
  assert.deepEqual(released, ["manual"]);
  assert.equal(logs.filter((message) => message.type === "cron-dispatch-request").length, 0);
});

test("a due time while the task's previous run is going, or too many runs are going, is recorded as skipped with its reason (row 1781)", async () => {
  const now = Date.parse("2026-09-24T12:00:00Z");
  const base = {
    recurring: true, maxRuns: null, dispatchAttempts: 0, retryAt: null, cronExpr: "* * * * *", scheduleRule: null,
    workspacePath: "/synthetic/workspace", workspaceKey: "/synthetic/workspace", prompt: "Synthetic", nextRunAt: now,
  };
  const automations = [
    { ...base, automationId: "still-going" },
    { ...base, automationId: "too-many" },
    { ...base, automationId: "one-time", recurring: false, maxRuns: 1 },
    { ...base, automationId: "free" },
  ];
  // [runs of this task going, scheduled runs going] for each overlap check, in the order the tick makes them.
  const counts: Record<string, [number, number]> = { "still-going": [1, 1], "too-many": [0, 3], "one-time": [1, 9], free: [0, 1] };
  let current = "";
  const skipped: Array<{ automationId: string; reason: string; skipKind?: string; nextRunAt: number | null; finalize?: boolean }> = [];
  const messages: SchedulerToMainMessage[] = [];
  let claimed = false;
  let done!: () => void;
  const finished = new Promise<void>((resolve) => { done = resolve; });
  class OverlapRepo {
    async ensureReady() {}
    async claimDue() { if (claimed) return []; claimed = true; return automations; }
    async claimManualRuns() { done(); return []; }
    async listEventAutomations() { return []; }
    async list() { return []; }
    async upsertRunClaimed() {}
    async getRun() { return null; }
    async getContextOperation() { return null; }
    async countGoingRuns(automationId?: string) {
      // The scheduler asks for the task first, then for all tasks; the task under test is the one claimed last.
      if (automationId) current = automationId;
      const [forTask, total] = counts[current]!;
      return automationId ? forTask : total;
    }
    async skipAndReschedule(input: (typeof skipped)[number]) { skipped.push(input); }
  }
  const source = await readFile(new URL("../packages/desktop/src/scheduler/index.ts", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  runInNewContext(compiled, {
    exports: {},
    require: (name: string) => {
      if (name === "@orvlet/shared" || name.startsWith("@orvlet/shared/automation-") || name === "@orvlet/shared/workspace-key" || name === "@orvlet/shared/idle-time-tasks") {
        return {
          AUTOMATION_BUDGET_UNREADABLE_ERROR, AUTOMATION_MISSED_ASLEEP_REASON, AUTOMATION_MISSED_EXPIRED_REASON, AUTOMATION_MISSED_REMOTE_REASON,
          automationTriggerForcesAskMode, isImmediateAutomationTrigger, parseAutomationRunId, resolveWorkspaceKey,
        };
      }
      if (name === "@orvlet/services/node" || name === "@orvlet/services/automation-scheduler") return {
        AutomationRepo: OverlapRepo, computeAutomationNextRunAt, decideMissedAutomationRun, decideOverlapSkip, isOneShotAutomation,
        resolveAutomationRunPrompt: async (automation: { prompt: string }) => automation.prompt,
        createAutomationEventMonitor: () => ({ sync: async () => {}, dispose() {} }),
        createGitHubService: () => ({}),
        createCliCommentSource: () => ({}),
        COMMENT_COMMAND_TASK_MODE, automationEventTaskTitle,
        createPullRequestWatchStore: () => ({ read: async () => ({ settings: { pollIntervalSeconds: 60 } }) }),
      };
      if (name === "./contextOperationRecovery.js") return { readContextRecovery: async () => null };
      if (name === "./automationWebhookSecretBridge.js") return webhookSecretBridgeModule;
      if (name === "./nextRun.js") return nextRunModule;
      if (name === "./idleTaskScheduling.js") return idleTaskSchedulingModule;
      if (name === "./manualClaimRelease.js") return { settleManualClaimForDispatchResult: async () => {} };
      throw new Error(`Unexpected scheduler dependency: ${name}`);
    },
    Date: class extends Date { static override now() { return now; } },
    setInterval: () => 1,
    clearInterval: () => {},
    process: {
      parentPort: { on: () => {}, postMessage: (message: SchedulerToMainMessage) => messages.push(message) },
      exit: (code: number) => { throw new Error(`Unexpected scheduler exit: ${code}`); },
    },
  });
  await finished;
  assert.deepEqual(skipped.map((entry) => [entry.automationId, entry.skipKind, entry.reason]), [
    ["still-going", "previous-run-going", AUTOMATION_PREVIOUS_RUN_STILL_GOING_REASON],
    ["too-many", "concurrency-limit", AUTOMATION_CONCURRENCY_LIMIT_REASON],
  ]);
  assert.ok(skipped.every((entry) => entry.nextRunAt === now + 60_000), "the next time is computed from now");
  assert.ok(skipped.every((entry) => entry.finalize !== true), "a recurring task is not finished by a skip");
  const dispatched = messages.filter((message) => message.type === "cron-dispatch-request").map((message) => message.automationId);
  assert.deepEqual(dispatched, ["one-time", "free"], "a one-time task and a task with room still start");
});
