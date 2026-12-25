// Row 1511 v297 (specs/memory-review-corrections.md): a correction and an exclusion made before the
// next scheduled run are honored by that run, fired by the real scheduler. Real parts: the Orvlet
// protocol agent on an isolated home with memory on, its memory store and memory/revise, the Host's
// AutomationService over a temporary tasks-index.sqlite, the scheduler utility process code
// (packages/desktop/src/scheduler/index.ts, run in a VM with a controlled clock, as
// tests/agent-data-self-scheduled-run.test.ts does), and the Host's run delivery
// (deliverCronRunPrompt) and outcome recording. Replaced: the model (a scripted server on
// 127.0.0.1) and Main's message forwarding.
// Run: pnpm exec tsx --test tests/memory-scheduled-run-row1511.test.ts (after building the CLI packages).
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import * as shared from "../packages/shared/src/index.ts";
import { resolveWorkspaceKey, type ModelSelection, type TraceId } from "../packages/shared/src/index.ts";
import type { CommandAck, CommandEnvelope } from "../packages/shared/src/orvlet-protocol-v4/index.ts";
import { hostCronRunMessageSchema } from "../packages/shared/src/validation.ts";
import { AutomationRepo } from "../packages/services/src/session/automationRepo.ts";
import { AutomationService } from "../packages/services/src/session/automationService.ts";
import { computeAutomationNextRunAt, isOneShotAutomation } from "../packages/services/src/session/automationCron.ts";
import { decideMissedAutomationRun } from "../packages/services/src/session/automationCatchUp.ts";
import { decideOverlapSkip } from "../packages/services/src/session/automationOverlap.ts";
import { COMMENT_COMMAND_TASK_MODE } from "../packages/services/src/session/automationEventTriggerRules.ts";
import { automationEventTaskTitle } from "../packages/services/src/session/automationEventMonitor.ts";
import { mergeAutomationMutationToolDenylist } from "../packages/services/src/orvlet-agent/automationToolPolicy.ts";
import {
  assertV4CommandAckOk,
  createHostCommandEnvelope,
  sendHostCasCommandV4,
} from "../packages/services/src/orvlet-agent/orvletV4HostCommand.ts";
import { deliverCronRunPrompt } from "../packages/desktop/src/host/cronRunTask.ts";
import { recordCronRunOutcomeBestEffort, settleCronRunTerminalOutcome } from "../packages/desktop/src/host/cronRunLifecycle.ts";
import type { MainToSchedulerMessage, SchedulerToMainMessage } from "../packages/desktop/src/scheduler/schedulerProtocol.ts";
import * as webhookSecretBridgeModule from "../packages/desktop/src/scheduler/automationWebhookSecretBridge.ts";
import * as manualClaimReleaseModule from "../packages/desktop/src/scheduler/manualClaimRelease.ts";
import * as nextRunModule from "../packages/desktop/src/scheduler/nextRun.ts";
import * as idleTaskSchedulingModule from "../packages/desktop/src/scheduler/idleTaskScheduling.ts";
import { resolveProjectMemoryRoot } from "../apps/orvlet-cli/packages/core/src/memory/project-root.ts";
import { runOrvletProtocolAgent } from "../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-entrypoint.ts";
import { createAcpHome } from "../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { FakeHost, requestText, startScriptedModel, type ModelStep } from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";

const script: ModelStep[] = [];
const isExtraction = (body: Record<string, unknown>) => requestText(body).includes("memory extraction subagent");
const RUN_ANSWER = "Scheduled parking check done.";

/**
 * The Host side of one run delivery: the task operations deliverCronRunPrompt calls, sent as the
 * services task adapter sends them (session/resume, v4 switchModelConfig/switchCollaborationMode
 * with CAS retry, v4 sendText with the run's automation id and mutation-tool denylist).
 */
function hostTaskBridge(host: FakeHost, calls: string[]) {
  const send = async (envelope: CommandEnvelope): Promise<CommandAck> => {
    const response = await host.call("v4/command", envelope);
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    return response.result as CommandAck;
  };
  return {
    async createTask(params: { workspacePath: string; mode?: string; automationId?: string }) {
      calls.push("createTask");
      const ack = await send(
        createHostCommandEnvelope({
          type: "createSession",
          payload: { workspaceId: params.workspacePath, config: { mode: params.mode ?? "build" } },
          sessionId: null as never,
        }),
      );
      assertV4CommandAckOk("createSession", ack, "automation run");
      const taskId = (ack as unknown as { result: { sessionId: string } }).result.sessionId;
      await host.subscribe(taskId);
      return { taskId } as never;
    },
    async setConfigOption(): Promise<never> {
      throw new Error("The run's model selection carries its configuration.");
    },
    async resumeTask(params: { taskId: string; workspacePath: string; workspaceIdentity?: string }) {
      calls.push(`resumeTask:${params.taskId}`);
      const resumed = await host.call(orvletProtocolMethods.sessionResume, {
        sessionId: params.taskId,
        workspace: { workspacePath: params.workspacePath, workspaceKey: resolveWorkspaceKey(params) },
      });
      assert.equal(resumed.error, undefined, JSON.stringify(resumed.error));
      await host.subscribe(params.taskId);
      return {} as never;
    },
    async setAutomationSessionConfig(params: { taskId: string; modelSelection: ModelSelection; thoughtLevel?: string; mode?: string }) {
      calls.push(`setAutomationSessionConfig:${params.taskId}`);
      await sendHostCasCommandV4({
        send,
        type: "switchModelConfig",
        payload: { provider: params.modelSelection.providerId, model: params.modelSelection.modelId, thought: params.thoughtLevel?.trim() ?? "" },
        sessionId: params.taskId,
        contextMessage: `automation session=${params.taskId}`,
      });
      const mode = params.mode?.trim();
      if (mode) {
        await sendHostCasCommandV4({
          send,
          type: "switchCollaborationMode",
          payload: { mode: mode as "build" },
          sessionId: params.taskId,
          contextMessage: `automation session=${params.taskId} mode=${mode}`,
        });
      }
      return [] as never;
    },
    async sendPrompt(params: { taskId: string; traceId: string; content: string; automationId?: string }) {
      calls.push(`sendPrompt:${params.taskId}:${params.traceId}`);
      const ack = await send(
        createHostCommandEnvelope({
          type: "sendText",
          payload: {
            text: params.content,
            heldQueueDisposition: "keepQueueAndSend",
            ...(params.automationId ? { automationId: params.automationId } : {}),
            toolDisallowlist: mergeAutomationMutationToolDenylist([]),
          },
          sessionId: params.taskId,
          commandId: params.traceId,
        }),
      );
      assertV4CommandAckOk("sendText", ack, `session=${params.taskId}`);
    },
  };
}

/** The real scheduler process code with its own AutomationRepo on the test database and a test clock. */
async function startScheduler(dbPath: string, clock: { now: number }) {
  const source = await readFile(new URL("../packages/desktop/src/scheduler/index.ts", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const posted: SchedulerToMainMessage[] = [];
  const listeners: Array<(event: { data: unknown }) => void> = [];
  const tickWaiters: Array<() => void> = [];
  let pollTimer: (() => void) | undefined;
  let exited!: (code: number) => void;
  const exit = new Promise<number>((resolve) => {
    exited = resolve;
  });
  class SchedulerRepo extends AutomationRepo {
    constructor() {
      super(dbPath);
    }
    // Every tick ends its claims with the manual runs; dispatch requests are posted by then.
    override async claimManualRuns(now: number) {
      const claimed = await super.claimManualRuns(now);
      for (const waiter of tickWaiters.splice(0)) waiter();
      return claimed;
    }
  }
  const nextTick = () => new Promise<void>((resolve) => tickWaiters.push(resolve));
  const firstTick = nextTick();
  runInNewContext(compiled, {
    exports: {},
    require: (name: string) => {
      if (name === "@orvlet/shared" || name.startsWith("@orvlet/shared/automation-") || name === "@orvlet/shared/workspace-key" || name === "@orvlet/shared/idle-time-tasks") return shared;
      if (name === "@orvlet/services/node" || name === "@orvlet/services/automation-scheduler") {
        return {
          AutomationRepo: SchedulerRepo,
          computeAutomationNextRunAt,
          decideMissedAutomationRun,
          decideOverlapSkip,
          resolveAutomationRunPrompt: async (a: { prompt: string }) => a.prompt,
          isOneShotAutomation,
          COMMENT_COMMAND_TASK_MODE,
          automationEventTaskTitle,
          // No event-triggered automations here (covered by automationEventTriggers tests).
          createAutomationEventMonitor: () => ({ sync: async () => undefined, dispose: async () => undefined, handleSlackChannelMessage: async () => undefined }),
          createGitHubService: () => ({}),
          createCliCommentSource: () => ({}),
          createPullRequestWatchStore: () => ({ read: async () => ({ settings: { pollIntervalSeconds: 60 } }) }),
        };
      }
      if (name === "./contextOperationRecovery.js") return { readContextRecovery: async () => null };
      if (name === "./automationWebhookSecretBridge.js") return webhookSecretBridgeModule;
      if (name === "./manualClaimRelease.js") return manualClaimReleaseModule;
      if (name === "./nextRun.js") return nextRunModule;
      if (name === "./idleTaskScheduling.js") return idleTaskSchedulingModule;
      throw new Error(`Unexpected scheduler dependency: ${name}`);
    },
    Date: class extends Date {
      static override now() {
        return clock.now;
      }
    },
    // The 20-second poll is driven by the test.
    setInterval: (callback: () => void) => {
      pollTimer = callback;
      return 1;
    },
    clearInterval: () => {
      pollTimer = undefined;
    },
    process: {
      parentPort: {
        on: (name: string, listener: (event: { data: unknown }) => void) => {
          assert.equal(name, "message");
          listeners.push(listener);
        },
        postMessage: (message: SchedulerToMainMessage) => posted.push(message),
      },
      exit: (code: number) => exited(code),
    },
  });
  await firstTick;
  return {
    posted,
    dispatchRequests: () => posted.filter((message) => message.type === "cron-dispatch-request"),
    /** One 20-second poll: resolves when its claims are done. */
    async poll() {
      assert.ok(pollTimer, "the scheduler polls");
      const done = nextTick();
      pollTimer();
      await done;
    },
    /** Main → scheduler; a dispatch result is settled before the tick it requests. */
    async send(message: MainToSchedulerMessage) {
      const done = message.type === "cron-dispatch-result" ? nextTick() : Promise.resolve();
      for (const listener of listeners) listener({ data: message });
      await done;
    },
    async dispose() {
      for (const listener of listeners) listener({ data: { type: "scheduler-dispose" } satisfies MainToSchedulerMessage });
      assert.equal(await exit, 0);
    },
  };
}


test("row 1511 v297: a run fired by the real scheduler uses the corrected memory and leaves out the excluded one", { timeout: 300_000 }, async () => {
  const model = await startScriptedModel((body) => (isExtraction(body) ? { text: "Nothing to save." } : (script.shift() ?? { text: "Done." })));
  const home = await createAcpHome(model.port, undefined, { modelProperties: { promptProfile: "full" } });
  const memoryRoot = resolveProjectMemoryRoot({ cliStorageRoot: join(home.home, ".orvlet", "cli"), workspacePath: home.workspace });
  const folderId = basename(dirname(memoryRoot));
  const tasksIndex = join(home.home, ".orvlet", "v2", "tasks-index.sqlite");
  const hostRepo = new AutomationRepo(tasksIndex);
  const automationService = new AutomationService(hostRepo);
  const clock = { now: Date.now() };
  const host = new FakeHost();
  host.runtimePreferences = { nativeSearchEnhancementsEnabled: false, memoryEnabled: true };
  const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "orvlet_desktop", version: "test" });
  let scheduler: Awaited<ReturnType<typeof startScheduler>> | undefined;
  const call = async (method: string, params: unknown) => (await host.call(method, params)) as { result?: Record<string, unknown>; error?: { message: string } };
  const retain = (args: Record<string, unknown>): ModelStep => ({ toolCall: { name: "MemoryRetain", arguments: { type: "project", ...args } } });
  try {
    // A task saves two memories.
    const created = await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "build" } });
    const taskId = (created.result as { sessionId: string }).sessionId;
    await host.subscribe(taskId);
    script.push(
      retain({ name: "parking-spot", description: "Where the user parks", content: "The parking spot is B12." }),
      retain({ name: "office-floor", description: "Floor of the user's office", content: "The office is on floor 7." }),
      { text: "Saved." },
    );
    await host.command("sendText", taskId, { text: "Remember my parking spot and my office floor." });
    await host.waitForAnswer(taskId, "Saved.", 60_000);

    // A weekly parking check is scheduled (one run, two minutes from now, in a new task).
    scheduler = await startScheduler(tasksIndex, clock);
    const AUTOMATION = "Weekly check: tell me where I park. AUTOMATION_INSTRUCTION_MARKER";
    const modelSelection: ModelSelection = { providerId: "fixture", modelId: "fixture-model" } as ModelSelection;
    const automation = await automationService.create({
      title: "Weekly parking check",
      cronExpr: "",
      prompt: AUTOMATION,
      workspacePath: home.workspace,
      recurring: false,
      relativeDelayMinutes: 2,
      mode: "build",
      modelSelection,
    } as never);

    // Before the run: the user corrects the parking memory and excludes the office topic.
    const edited = await call("memory/revise", { folderId, revision: { action: "edit", name: "parking-spot", description: "Where the user parks: spot C3", body: "The parking spot is C3." } });
    assert.equal(edited.error, undefined, JSON.stringify(edited.error));
    const excluded = await call("memory/revise", { folderId, revision: { action: "exclude", exclusion: { kind: "phrase", phrase: "office" } } });
    assert.equal(excluded.error, undefined, JSON.stringify(excluded.error));

    // Not yet due: nothing runs. At its time the scheduler claims it and asks Main to run it.
    await scheduler.poll();
    assert.equal(scheduler.dispatchRequests().length, 0, "not run early");
    clock.now = automation.nextRunAt! + 1_000;
    await scheduler.poll();
    const requests = scheduler.dispatchRequests();
    assert.equal(requests.length, 1, "the scheduler fired the run");
    const request = requests[0]! as Extract<SchedulerToMainMessage, { type: "cron-dispatch-request" }>;
    assert.equal(request.automationId, automation.automationId);
    assert.equal(request.prompt, AUTOMATION);
    const cronRun = hostCronRunMessageSchema.parse({
      type: "cron-run",
      automationId: request.automationId,
      runId: request.runId,
      prompt: request.prompt,
      ...(request.targetTaskId ? { targetTaskId: request.targetTaskId } : {}),
      modelSelection: request.modelSelection,
      mode: request.mode,
      workspacePath: request.workspacePath,
      workspaceIdentity: request.workspaceIdentity,
    });

    // The Host delivers it: a new task, the automation prompt sent with the automation id.
    const workspaceKey = resolveWorkspaceKey(cronRun);
    const run = { runId: cronRun.runId, automationId: cronRun.automationId, workspaceKey, scheduledAt: automation.nextRunAt!, trigger: "schedule" as const };
    const logWarn = (message: string, error: unknown) => assert.fail(`${message}: ${String(error)}`);
    const calls: string[] = [];
    script.push({ text: RUN_ANSWER });
    const before = model.turnRequests.length;
    const delivered = await deliverCronRunPrompt({
      orvletTaskService: hostTaskBridge(host, calls) as never,
      automationId: cronRun.automationId,
      workspacePath: cronRun.workspacePath,
      mode: cronRun.mode as never,
      traceId: cronRun.runId as TraceId,
      modelSelection: await hostRepo.fixRunModelSelection(cronRun.runId, cronRun.modelSelection!),
      prompt: cronRun.prompt,
      onTaskReady: () => void recordCronRunOutcomeBestEffort({ ...run, repo: hostRepo, outcome: "running", logWarn }),
    });
    assert.equal(delivered.existing, false);
    await scheduler.send({ type: "cron-dispatch-result", runId: cronRun.runId, ok: true, taskId: delivered.taskId, sessionId: delivered.taskId });
    await host.waitForAnswer(delivered.taskId, RUN_ANSWER, 60_000);
    await settleCronRunTerminalOutcome({ ...run, repo: hostRepo, outcome: "succeeded", logWarn });

    const runRequests = model.turnRequests.slice(before).filter((body) => !isExtraction(body)).map(requestText);
    assert.ok(runRequests.length >= 1, "the run reached the model");
    const runText = runRequests.join("\n");
    assert.match(runText, /AUTOMATION_INSTRUCTION_MARKER/u, "the automation's own instruction reaches the model unchanged");
    assert.match(runText, /spot C3/u, "the run's memory index carries the corrected memory");
    assert.doesNotMatch(runText, /B12/u, "the old value is gone");
    assert.doesNotMatch(runText, /floor 7|office-floor\.md/u, "the excluded topic stays out of the run");
    const [history] = await hostRepo.listRuns(automation.automationId);
    assert.equal(history?.dispatchStatus, "dispatched");
    assert.equal(history?.sessionId, delivered.taskId);
    assert.equal(history?.outcome, "succeeded");
    console.log(JSON.stringify({ calls, runId: cronRun.runId, history: { dispatchStatus: history?.dispatchStatus, outcome: history?.outcome }, memoryIndexInRun: (runRequests[0]!.match(/parking[^"\\]{0,120}/u) ?? [""])[0] }, null, 2));
  } finally {
    await scheduler?.dispose();
    host.input.end();
    await agent.catch(() => undefined);
    hostRepo.close();
    await model.close();
    await home.cleanup();
  }
});
