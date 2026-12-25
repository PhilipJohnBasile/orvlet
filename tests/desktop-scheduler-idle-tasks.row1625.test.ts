// Run with: pnpm exec tsx --test tests/desktop-scheduler-idle-tasks.row1625.test.ts
// specs/idle-time-tasks.md: the real scheduler source (compiled in a sandbox, as in
// tests/desktop-scheduler-runtime.test.ts) never treats an idle-time task as missed, dispatches only
// the oldest idle-time task of a tick, defers the others with the reason, sends a damaged mode as Ask
// before changes, and passes the Host's wait reason to the repository.
import * as webhookSecretBridgeModule from "../packages/desktop/src/scheduler/automationWebhookSecretBridge.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import test from "node:test";
import ts from "typescript";
import {
  AUTOMATION_BUDGET_UNREADABLE_ERROR,
  AUTOMATION_MISSED_ASLEEP_REASON,
  AUTOMATION_MISSED_REMOTE_REASON,
  IDLE_TASK_EARLIER_TASK_REASON,
  IDLE_TASK_RECHECK_MS,
  automationTriggerForcesAskMode,
  idleTaskDispatchMode,
  isImmediateAutomationTrigger,
  parseAutomationRunId,
  resolveWorkspaceKey,
} from "../packages/shared/src/index.ts";
import { computeAutomationNextRunAt, isOneShotAutomation } from "../packages/services/src/session/automationCron.ts";
import { decideMissedAutomationRun } from "../packages/services/src/session/automationCatchUp.ts";
import { decideOverlapSkip } from "../packages/services/src/session/automationOverlap.ts";
import { COMMENT_COMMAND_TASK_MODE } from "../packages/services/src/session/automationEventTriggerRules.ts";
import { automationEventTaskTitle } from "../packages/services/src/session/automationEventMonitor.ts";
import type { SchedulerToMainMessage } from "../packages/desktop/src/scheduler/schedulerProtocol.ts";
import * as nextRunModule from "../packages/desktop/src/scheduler/nextRun.ts";
import * as idleTaskSchedulingModule from "../packages/desktop/src/scheduler/idleTaskScheduling.ts";

test("idle-time tasks are never missed, start one at a time oldest first, and only in Plan or Ask", async () => {
  const now = Date.parse("2026-10-20T12:00:00Z");
  const base = {
    recurring: false, maxRuns: null, dispatchAttempts: 0, retryAt: null, cronExpr: "0 9 20 10 *", scheduleRule: null,
    workspacePath: "/synthetic/workspace", workspaceKey: "/synthetic/workspace", prompt: "Idle work",
    idleConditions: { idleMinutes: 0, requireAcPower: false },
    // An ordinary automation with this policy and this lateness would be skipped as missed.
    catchUpPolicy: "skip",
  };
  const automations = [
    { ...base, automationId: "idle-newer", createdAt: 2, nextRunAt: now - 2 * 3_600_000, mode: "build" },
    { ...base, automationId: "idle-older", createdAt: 1, nextRunAt: now - 3 * 3_600_000, mode: "yolo" },
  ];
  const messages: SchedulerToMainMessage[] = [];
  const deferred: Array<{ automationId: string; runId: string; nextRunAt: number; waitReason?: string }> = [];
  const skipped: string[] = [];
  let messageHandler: ((event: { data: unknown }) => void) | undefined;
  let claimed = false;
  let tickDone!: () => void;
  const ready = new Promise<void>((resolve) => { tickDone = resolve; });
  let olderDeferred!: () => void;
  const settledDeferral = new Promise<void>((resolve) => { olderDeferred = resolve; });
  class IdleRepo {
    async ensureReady() {}
    async claimDue() {
      if (claimed) return [];
      claimed = true;
      return automations;
    }
    async claimManualRuns() { tickDone(); return []; }
    async listEventAutomations() { return []; }
    async list() { return []; }
    async skipAndReschedule(input: { automationId: string }) { skipped.push(input.automationId); }
    async deferClaimedRun(input: (typeof deferred)[number]) {
      deferred.push(input);
      if (input.automationId === "idle-older") olderDeferred();
    }
    async upsertRunClaimed() {}
    async getRun() { return null; }
    async countGoingRuns() { return 0; }
    async get(id: string) { return automations.find((entry) => entry.automationId === id) ?? null; }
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
          automationTriggerForcesAskMode, isImmediateAutomationTrigger, parseAutomationRunId, resolveWorkspaceKey,
          IDLE_TASK_EARLIER_TASK_REASON, IDLE_TASK_RECHECK_MS, idleTaskDispatchMode,
        };
      }
      if (name === "@orvlet/services/node" || name === "@orvlet/services/automation-scheduler") return {
        AutomationRepo: IdleRepo, computeAutomationNextRunAt, decideMissedAutomationRun, decideOverlapSkip, isOneShotAutomation,
        resolveAutomationRunPrompt: async (a: { prompt: string }) => a.prompt,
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
      parentPort: {
        on: (name: string, callback: typeof messageHandler) => {
          assert.equal(name, "message");
          messageHandler = callback;
        },
        postMessage: (message: SchedulerToMainMessage) => messages.push(message),
      },
      exit: (code: number) => { throw new Error(`Unexpected scheduler exit: ${code}`); },
    },
  });
  await ready;
  assert.deepEqual(skipped, [], "an idle-time task is never recorded as missed");
  const dispatches = messages.filter((message) => message.type === "cron-dispatch-request");
  assert.equal(dispatches.length, 1, "one idle-time task per tick");
  const [dispatch] = dispatches;
  assert.ok(dispatch && dispatch.type === "cron-dispatch-request");
  assert.equal(dispatch.automationId, "idle-older", "the oldest submission goes first");
  assert.equal(dispatch.runId, `idle-older:${now - 3 * 3_600_000}`, "no catch-up rewrite of the occurrence");
  assert.equal(dispatch.mode, "build", "a damaged Full access mode is sent as Ask before changes");
  assert.deepEqual(JSON.parse(JSON.stringify(deferred)), [{
    automationId: "idle-newer",
    runId: `idle-newer:${now - 2 * 3_600_000}`,
    nextRunAt: now + IDLE_TASK_RECHECK_MS,
    waitReason: IDLE_TASK_EARLIER_TASK_REASON,
  }]);
  // The Host says it waits: the reason is passed to the repository with the recheck time.
  assert.ok(messageHandler);
  messageHandler({ data: {
    type: "cron-dispatch-result", runId: dispatch.runId, ok: false, failureKind: "deferred",
    retryAt: now + IDLE_TASK_RECHECK_MS, error: "Waiting while another task is running.",
  } });
  await settledDeferral;
  assert.deepEqual(JSON.parse(JSON.stringify(deferred.at(-1))), {
    automationId: "idle-older",
    runId: dispatch.runId,
    nextRunAt: now + IDLE_TASK_RECHECK_MS,
    waitReason: "Waiting while another task is running.",
  });
  assert.equal(messages.some((message) => message.type === "scheduler-log" && message.level === "error"), false);
});
