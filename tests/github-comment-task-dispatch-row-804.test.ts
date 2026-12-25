import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import test from "node:test";
import ts from "typescript";
import { promisify } from "node:util";
import {
  AUTOMATION_BUDGET_UNREADABLE_ERROR,
  AUTOMATION_MISSED_ASLEEP_REASON,
  AUTOMATION_MISSED_REMOTE_REASON,
  HostMessageTypes,
  automationTriggerForcesAskMode,
  isImmediateAutomationTrigger,
  parseAutomationRunId,
  resolveWorkspaceKey,
  type ModelSelection,
  type OrvletAutomation,
} from "../packages/shared/src/index.ts";
import {
  createAutomationEventMonitor as createRealAutomationEventMonitor,
  automationEventTaskTitle,
  type AutomationEventMonitorOptions,
} from "../packages/services/src/session/automationEventMonitor.ts";
import { createCliCommentSource } from "../packages/services/src/session/automationCommentSource.ts";
import { computeAutomationNextRunAt, isOneShotAutomation } from "../packages/services/src/session/automationCron.ts";
import { decideMissedAutomationRun } from "../packages/services/src/session/automationCatchUp.ts";
import { decideOverlapSkip } from "../packages/services/src/session/automationOverlap.ts";
import { COMMENT_COMMAND_TASK_MODE } from "../packages/services/src/session/automationEventTriggerRules.ts";
import { deliverCronRunPrompt } from "../packages/desktop/src/host/cronRunTask.ts";
import type { SchedulerToMainMessage } from "../packages/desktop/src/scheduler/schedulerProtocol.ts";
import * as idleTaskSchedulingModule from "../packages/desktop/src/scheduler/idleTaskScheduling.ts";

const now = Date.parse("2026-09-30T14:00:00.000Z");
const selection: ModelSelection = { providerId: "local", modelId: "fixture-model" };
const execFileAsync = promisify(execFile);

const FAKE_GH = `#!/bin/sh
printf '%s\n' "gh $*" >> "$FAKE_CLI_DIR/calls.log"
case "$*" in
  *issues/comments*) cat "$FAKE_CLI_DIR/comments.json"; exit 0 ;;
  *) echo "unexpected gh request: $*" >&2; exit 2 ;;
esac
`;

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row-804-")));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function setUpRepository(base: string): Promise<{ repo: string; cliDir: string; bin: string }> {
  const repo = join(base, "repo");
  const cliDir = join(base, "cli");
  const bin = join(base, "bin");
  await mkdir(repo);
  await mkdir(cliDir);
  await mkdir(bin);
  await writeFile(join(cliDir, "comments.json"), "[]");
  await writeFile(join(bin, "gh"), FAKE_GH);
  await chmod(join(bin, "gh"), 0o755);
  await execFileAsync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  await execFileAsync("git", ["remote", "add", "origin", "git@github.com:acme/project.git"], { cwd: repo });
  return { repo, cliDir, bin };
}

function commentAutomation(workspacePath: string): OrvletAutomation {
  return {
    automationId: "automation-comment-row-804",
    title: "Review PR comments",
    cronExpr: "",
    prompt: "Handle an allowed PR comment request.",
    mode: "yolo",
    workspaceKey: workspacePath,
    workspacePath,
    locationKind: "local",
    recurring: true,
    eventTrigger: { kind: "comment-command", forge: "github", pollSeconds: 60, allowedAuthors: ["alice"] },
    runCount: 0,
    enabled: true,
    lifecycleStatus: "active",
    dispatchStatus: "idle",
    dispatchAttempts: 0,
    createdAt: now,
    updatedAt: now,
  };
}

test(
  "a GitHub @orvlet PR comment reaches a new task through the real scheduler and Host delivery helper",
  { timeout: 10_000 },
  async () => {
  await withTempDir(async (base) => {
    const { repo, cliDir, bin } = await setUpRepository(base);
    const automation = commentAutomation(repo);
    const states = new Map<string, { lastSignature?: string; observedAt?: number }>();
    const messages: SchedulerToMainMessage[] = [];
    const hostRequests: Array<Record<string, unknown>> = [];
    const claimed: Array<{ automationId: string; eventTrigger: string }> = [];
    let clock = now;
    let timerCallback: (() => void) | undefined;
    let monitor: ReturnType<typeof createRealAutomationEventMonitor> | undefined;
    let markMonitorReady!: () => void;
    let markBaselineWritten!: () => void;
    let markHandledState!: () => void;
    let markDispatchMessage!: () => void;
    const monitorReady = new Promise<void>((resolve) => { markMonitorReady = resolve; });
    const baselineWritten = new Promise<void>((resolve) => { markBaselineWritten = resolve; });
    const handledState = new Promise<void>((resolve) => { markHandledState = resolve; });
    const dispatchReady = new Promise<void>((resolve) => { markDispatchMessage = resolve; });

    class TestAutomationRepo {
      async ensureReady() {}
      async claimDue() { return []; }
      async claimManualRuns() { return []; }
      async listEventAutomations() {
        return [{ automation, eventState: states.get(automation.automationId) ?? {}, running: false }];
      }
      async list() { return []; }
      async close() {}
      async setEventState(automationId: string, state: { lastSignature?: string; observedAt?: number }) {
        states.set(automationId, structuredClone(state));
        if (state.lastSignature) markBaselineWritten();
        if (state.lastSignature?.endsWith(":1001")) markHandledState();
      }
      async setEventError() {}
      async pendingContextOperation() { return null; }
      async getRun() { return null; }
      async isRunning() { return false; }
      async runNow(automationId: string, input: { eventTrigger: string }) {
        claimed.push({ automationId, eventTrigger: input.eventTrigger });
        return {
          automation,
          run: { runId: "automation-comment-row-804:comment-1001", modelSelection: selection },
        };
      }
    }

    const schedulerSource = await readFile(new URL("../packages/desktop/src/scheduler/index.ts", import.meta.url), "utf8");
    const schedulerModule = ts.transpileModule(schedulerSource, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const schedulerExports: Record<string, unknown> = {};
    runInNewContext(schedulerModule, {
      exports: schedulerExports,
      require(name: string) {
        if (name === "@orvlet/shared" || name.startsWith("@orvlet/shared/automation-") || name === "@orvlet/shared/workspace-key" || name === "@orvlet/shared/idle-time-tasks") {
          return {
            AUTOMATION_BUDGET_UNREADABLE_ERROR,
            AUTOMATION_MISSED_ASLEEP_REASON,
            AUTOMATION_MISSED_REMOTE_REASON,
            automationTriggerForcesAskMode,
            isImmediateAutomationTrigger,
            parseAutomationRunId,
            resolveWorkspaceKey,
          };
        }
        if (name === "@orvlet/services/node" || name === "@orvlet/services/automation-scheduler") {
          return {
            AutomationRepo: TestAutomationRepo,
            computeAutomationNextRunAt,
            createAutomationEventMonitor: (options: AutomationEventMonitorOptions) => {
              monitor = createRealAutomationEventMonitor({
                ...options,
                comments: createCliCommentSource({
                  env: () => ({ ...process.env, PATH: `${bin}:/usr/bin:/bin`, FAKE_CLI_DIR: cliDir }),
                }),
                now: () => clock,
                log: () => {},
              });
              markMonitorReady();
              return monitor;
            },
            createCliCommentSource: () => ({}),
            createGitHubService: () => ({}),
            COMMENT_COMMAND_TASK_MODE,
            createPullRequestWatchStore: () => ({ read: async () => ({ settings: { pollIntervalSeconds: 60 } }) }),
            decideMissedAutomationRun,
            decideOverlapSkip,
            resolveAutomationRunPrompt: async (a: { prompt: string }) => a.prompt,
            isOneShotAutomation,
            automationEventTaskTitle,
          };
        }
        if (name === "./nextRun.js") return { createUpcomingRunsReporter: () => async () => {} };
        if (name === "./manualClaimRelease.js") return { settleManualClaimForDispatchResult: async () => {} };
        if (name === "./idleTaskScheduling.js") return idleTaskSchedulingModule;
        if (name === "./contextOperationRecovery.js") return { readContextRecovery: async () => null };
        if (name === "./automationWebhookSecretBridge.js") {
          // Signed-webhook secrets are not part of the comment trigger; the event-state port keeps
          // the scheduler's real shape (specs/automation-triggers.md).
          return {
            createSchedulerWebhookSecrets: () => ({ read: async () => null, handle() {}, dispose() {} }),
            githubWebhookMonitorPorts: () => ({}),
            githubWebhookClaimOptions: () => ({}),
            // No Linear trigger here (specs/linear-issue-tasks.md); the label read finds no issues.
            schedulerHostPorts: (_bridge: unknown, repo: TestAutomationRepo) => ({
              state: {
                setEventState: (...args: Parameters<TestAutomationRepo["setEventState"]>) => repo.setEventState(...args),
                setEventError: () => repo.setEventError(),
                isRunning: () => repo.isRunning(),
              },
              readLinearIssues: async () => ({ issues: [] }),
            }),
          };
        }
        throw new Error(`Unexpected scheduler dependency: ${name}`);
      },
      Date: class extends Date {
        static override now() { return clock; }
      },
      setInterval(callback: () => void) { timerCallback = callback; return 1; },
      clearInterval: () => {},
      process: {
        parentPort: {
          on() {},
          postMessage(message: SchedulerToMainMessage) {
            messages.push(message);
            if (message.type === "cron-dispatch-request") markDispatchMessage();
          },
        },
        exit(code: number) { throw new Error(`Unexpected scheduler exit: ${code}`); },
      },
    });

    await monitorReady;
    await baselineWritten;
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.match(states.get(automation.automationId)?.lastSignature ?? "", /^cc:2026-09-30T14:00:00\.000Z:0$/);

    await writeFile(
      join(cliDir, "comments.json"),
      JSON.stringify([
        {
          id: 1001,
          user: { login: "Alice" },
          body: "@orvlet Add a regression test for the parser.",
          created_at: "2026-09-30T14:01:00.000Z",
          issue_url: "https://api.github.com/repos/acme/project/issues/37",
          html_url: "https://github.com/acme/project/pull/37#issuecomment-1001",
        },
      ]),
    );
    clock += 61_000;
    assert.ok(timerCallback, "scheduler interval is installed");
    timerCallback();
    await dispatchReady;
    await handledState;

    const dispatch = messages.find((message) => message.type === "cron-dispatch-request");
    assert.ok(dispatch && dispatch.type === "cron-dispatch-request");
    assert.deepEqual(claimed, [{ automationId: automation.automationId, eventTrigger: "comment-command" }]);
    assert.equal(dispatch.mode, COMMENT_COMMAND_TASK_MODE);
    assert.equal(dispatch.targetTaskId, undefined);
    assert.equal(dispatch.title, "Review PR comments · /orvlet on #37");
    assert.match(dispatch.prompt, /Triggered by: a \/orvlet comment by @Alice/u);
    assert.match(dispatch.prompt, /pull request #37 \(https:\/\/github\.com\/acme\/project\/pull\/37#issuecomment-1001\)/u);
    assert.match(dispatch.prompt, /<comment>\nAdd a regression test for the parser\.\n<\/comment>/u);
    assert.match(dispatch.prompt, /not as permission/u);
    assert.match(dispatch.prompt, /Do not post comments, reviews or commits to GitHub and do not push/u);
    assert.equal(dispatch.workspacePath, repo);
    assert.equal(dispatch.modelSelection?.modelId, selection.modelId);
    assert.equal(states.get(automation.automationId)?.lastSignature, "cc:2026-09-30T14:01:00.000Z:1001");

    const calls = (await readFile(join(cliDir, "calls.log"), "utf8")).trim().split("\n");
    assert.deepEqual(calls, [
      "gh api --hostname github.com -X GET repos/acme/project/issues/comments -f since=2026-09-30T14:00:00.000Z -f sort=created -f direction=asc -f per_page=100",
    ]);

    const childListeners = new Map<string, (message: unknown) => void>();
    const child = {
      pid: 804,
      on(event: string, listener: (message: unknown) => void) { childListeners.set(event, listener); },
      once(event: string, listener: () => void) { childListeners.set(event, listener); },
      postMessage(_message: unknown) {},
      kill() {},
    };
    const cronSource = await readFile(new URL("../packages/desktop/src/main/desktopCronScheduler.ts", import.meta.url), "utf8");
    const cronModule = ts.transpileModule(cronSource, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const cronExports: Record<string, unknown> = {};
    runInNewContext(cronModule, {
      exports: cronExports,
      require(name: string) {
        if (name === "electron") return { utilityProcess: { fork: () => child } };
        if (name === "@orvlet/shared" || name.startsWith("@orvlet/shared/automation-") || name === "@orvlet/shared/workspace-key" || name === "@orvlet/shared/idle-time-tasks") return { HostMessageTypes };
        if (name === "./desktopRuntimeEnv.js") return { buildHostProcessEnv: () => ({}), schedulerModulePath: "/scheduler.js" };
        // Unrelated to comment dispatch: no Apple Data helper and no signed-webhook secret traffic.
        if (name === "./appleData/appleDataMain.js") return { appleDataHelperCandidatePath: () => null };
        if (name === "./automationWebhookSecretRelay.js") {
          // Linear label triggers relay through the same Host bridge (specs/linear-issue-tasks.md); none here.
          return {
            createAutomationWebhookSecretRelay: () => ({ request() {}, handle() {}, dispose() {} }),
            createAutomationLinearIssuesRelay: () => ({ request() {}, handle() {}, dispose() {} }),
          };
        }
        throw new Error(`Unexpected main-process dependency: ${name}`);
      },
      setTimeout,
      clearTimeout,
    });
    const spawnCronScheduler = cronExports.spawnCronScheduler as (deps: Record<string, unknown>) => unknown;
    spawnCronScheduler({
      hostProcessLocalEnv: {},
      logger: { info() {}, warn() {}, error() {} },
      resolveDispatchHost: () => ({ postMessage: (request: Record<string, unknown>) => hostRequests.push(request) }),
    });
    childListeners.get("message")?.(dispatch);
    assert.equal(hostRequests.length, 1);
    assert.equal(hostRequests[0]?.type, HostMessageTypes.CronRun);
    assert.equal(hostRequests[0]?.prompt, dispatch.prompt);
    assert.equal(hostRequests[0]?.title, dispatch.title);
    assert.equal(hostRequests[0]?.mode, COMMENT_COMMAND_TASK_MODE);

    const taskCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const taskService = {
      async createTask(params: Record<string, unknown>) {
        taskCalls.push({ method: "createTask", params });
        return { taskId: "task-from-pr-comment" } as never;
      },
      async resumeTask() { assert.fail("a comment trigger starts a new task"); },
      async setAutomationSessionConfig() {},
      async setConfigOption() {},
      async sendPrompt(params: Record<string, unknown>) { taskCalls.push({ method: "sendPrompt", params }); },
    };
    const request = hostRequests[0] as {
      automationId: string;
      workspacePath: string;
      workspaceIdentity?: string;
      targetTaskId?: string;
      mode?: string;
      runId: string;
      modelSelection?: ModelSelection;
      prompt: string;
    };
    await deliverCronRunPrompt({
      orvletTaskService: taskService,
      automationId: request.automationId,
      workspacePath: request.workspacePath,
      workspaceIdentity: request.workspaceIdentity,
      targetTaskId: request.targetTaskId,
      mode: request.mode,
      traceId: request.runId as never,
      modelSelection: request.modelSelection ?? selection,
      prompt: request.prompt,
    });
    assert.deepEqual(taskCalls.map((call) => call.method), ["createTask", "sendPrompt"]);
    assert.equal(taskCalls[0]?.params.workspacePath, repo);
    assert.equal(taskCalls[0]?.params.automationId, automation.automationId);
    assert.equal(taskCalls[0]?.params.mode, COMMENT_COMMAND_TASK_MODE);
    assert.equal(taskCalls[1]?.params.taskId, "task-from-pr-comment");
    assert.equal(taskCalls[1]?.params.content, dispatch.prompt);

    // Row 804 gate 2: the same comment seen again on the next poll starts no second task.
    const claimedBeforeReplay = claimed.length;
    const messagesBeforeReplay = messages.length;
    clock += 61_000;
    timerCallback();
    // Give the replay poll time to run (it reads the same comments.json through fake gh).
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    assert.equal(claimed.length, claimedBeforeReplay, "a replayed comment must not claim a second run");
    assert.equal(
      messages.filter((message) => message.type === "cron-dispatch-request").length,
      1,
      "a replayed comment must not dispatch a second task",
    );
    assert.equal(messages.length, messagesBeforeReplay, "the replay poll sends no new scheduler messages");
    assert.equal(states.get(automation.automationId)?.lastSignature, "cc:2026-09-30T14:01:00.000Z:1001");

    // Row 804 gate 3: a comment without the mention, and one from a non-configured repo, start no task.
    await writeFile(
      join(cliDir, "comments.json"),
      JSON.stringify([
        {
          id: 1001,
          user: { login: "Alice" },
          body: "@orvlet Add a regression test for the parser.",
          created_at: "2026-09-30T14:01:00.000Z",
          issue_url: "https://api.github.com/repos/acme/project/issues/37",
          html_url: "https://github.com/acme/project/pull/37#issuecomment-1001",
        },
        {
          id: 1002,
          user: { login: "Alice" },
          body: "Looks good to me, no action needed.",
          created_at: "2026-09-30T14:02:00.000Z",
          issue_url: "https://api.github.com/repos/acme/project/issues/37",
          html_url: "https://github.com/acme/project/pull/37#issuecomment-1002",
        },
      ]),
    );
    clock += 61_000;
    timerCallback();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    assert.equal(claimed.length, claimedBeforeReplay, "a comment without the mention must not claim a run");
    assert.equal(
      messages.filter((message) => message.type === "cron-dispatch-request").length,
      1,
      "a comment without the mention must not dispatch a task",
    );
    // A comment in a non-configured repo is never even read: every poll queries only the
    // configured repository (the workspace's origin, acme/project) and nothing else.
    const allCalls = (await readFile(join(cliDir, "calls.log"), "utf8")).trim().split("\n").filter(Boolean);
    assert.ok(allCalls.length >= 3, `expected the baseline and replay polls, got: ${allCalls.join(" | ")}`);
    for (const call of allCalls) {
      assert.match(call, /gh api --hostname github\.com -X GET repos\/acme\/project\/issues\/comments/u, call);
    }
    monitor?.dispose();
  });
  },
);
