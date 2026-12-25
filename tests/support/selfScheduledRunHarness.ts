// Shared harness for the row-332 self-scheduled run tests (scripted and real model): two agent
// processes on one isolated home, the Host's automation handler and AutomationService, the real
// scheduler process code on a controlled clock, and the Host's run delivery.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import * as shared from "../../packages/shared/src/index.ts";
import {
  orvletProtocolMethods,
  resolveWorkspaceKey,
  type ModelSelection,
  type OrvletProtocolRequest,
} from "../../packages/shared/src/index.ts";
import type { CommandAck, CommandEnvelope } from "../../packages/shared/src/orvlet-protocol-v4/index.ts";
import { AutomationRepo } from "../../packages/services/src/session/automationRepo.ts";
import { AutomationService } from "../../packages/services/src/session/automationService.ts";
import { computeAutomationNextRunAt, isOneShotAutomation } from "../../packages/services/src/session/automationCron.ts";
import { decideMissedAutomationRun } from "../../packages/services/src/session/automationCatchUp.ts";
import { decideOverlapSkip } from "../../packages/services/src/session/automationOverlap.ts";
import { resolveAutomationRunPrompt } from "../../packages/services/src/session/automationSkillFile.ts";
import { COMMENT_COMMAND_TASK_MODE } from "../../packages/services/src/session/automationEventTriggerRules.ts";
import { automationEventTaskTitle } from "../../packages/services/src/session/automationEventMonitor.ts";
import { handleAutomationProtocolRequest } from "../../packages/services/src/orvlet-agent/automationProtocolRequests.ts";
import { resolveAutomationProtocolFieldSupport } from "../../packages/services/src/orvlet-agent/automationProtocolCompatibility.ts";
import { mergeAutomationMutationToolDenylist } from "../../packages/services/src/orvlet-agent/automationToolPolicy.ts";
import {
  assertV4CommandAckOk,
  createHostCommandEnvelope,
  sendHostCasCommandV4,
} from "../../packages/services/src/orvlet-agent/orvletV4HostCommand.ts";
import type { MainToSchedulerMessage, SchedulerToMainMessage } from "../../packages/desktop/src/scheduler/schedulerProtocol.ts";
import * as webhookSecretBridgeModule from "../../packages/desktop/src/scheduler/automationWebhookSecretBridge.ts";
import * as manualClaimReleaseModule from "../../packages/desktop/src/scheduler/manualClaimRelease.ts";
import * as nextRunModule from "../../packages/desktop/src/scheduler/nextRun.ts";
import * as idleTaskSchedulingModule from "../../packages/desktop/src/scheduler/idleTaskScheduling.ts";
import * as contextOperationRecoveryModule from "../../packages/desktop/src/scheduler/contextOperationRecovery.ts";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { FakeHost } from "../../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";

export type Body = Record<string, unknown>;
export type ChatMessage = { role: string; content?: unknown };

export const TSX = fileURLToPath(new URL("../../node_modules/.bin/tsx", import.meta.url));
export const AGENT_FIXTURE = fileURLToPath(new URL("../../apps/orvlet-cli/packages/bootstrap/test/v4-stdio-agent-fixture.ts", import.meta.url));

/** ORVLET_TEST_TRACE=1 prints the recorded run (schedule, dispatch, read-back, history). */
export const trace = (label: string, value: unknown) => {
  if (process.env.ORVLET_TEST_TRACE) console.error(`[run] ${label}: ${JSON.stringify(value)}`);
};
export const messagesOf = (body: Body) => (body.messages as ChatMessage[] | undefined) ?? [];
export const textOf = (content: unknown) => (typeof content === "string" ? content : JSON.stringify(content ?? ""));
/**
 * The tools a request offers: those sent with schemas plus the deferred tools ToolSearch's index lists
 * (specs/provider-neutral-models.md "Tool search"), since a deferred tool is callable by its exact name.
 */
export const offeredTools = (body: Body) => {
  const tools = (body.tools ?? []) as Array<{ function?: { name?: string; description?: string } }>;
  const names = tools.map((tool) => tool.function?.name ?? "");
  const search = tools.find((tool) => tool.function?.name === "ToolSearch")?.function?.description ?? "";
  const index = search.split(/^Deferred tools \(\d+\), name: summary:$/mu)[1] ?? "";
  return [...names, ...[...index.matchAll(/^- ([^:\s]+)/gmu)].map((match) => match[1]!)];
};

/** Tool results the model received after the last user message that contains `marker`. */
export function toolResultsAfter(body: Body, marker: string): string[] | undefined {
  const messages = messagesOf(body);
  let start = -1;
  messages.forEach((message, index) => {
    if (message.role === "user" && textOf(message.content).includes(marker)) start = index;
  });
  if (start < 0) return undefined;
  return messages.slice(start + 1).filter((message) => message.role === "tool").map((message) => textOf(message.content));
}

export type Pending = { interactionId: string; payload: { kind: string; options: Array<{ optionId: string; kind?: string }> } };

export function pendingInteractions(host: FakeHost, sessionId: string): Pending[] {
  let value: unknown = [];
  for (const wire of host.frames) {
    if (wire.topic !== `conversation/${sessionId}`) continue;
    const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
    if (!payload) continue;
    const snapshot = payload.snapshot as Record<string, unknown> | undefined;
    if (payload.kind === "snapshot" && snapshot && "pendingInteractions" in snapshot) value = snapshot.pendingInteractions;
    for (const delta of (payload.deltas ?? []) as Array<{ op?: string; patch?: Record<string, unknown> }>) {
      if (delta.op === "state.updated" && delta.patch && "pendingInteractions" in delta.patch) value = delta.patch.pendingInteractions;
    }
  }
  return value as Pending[];
}

/** The user allows the CronCreate approval once (the desktop answers through the v4 interaction). */
export async function allowOnce(host: FakeHost, sessionId: string, match: RegExp): Promise<string> {
  await host.waitFor(() => pendingInteractions(host, sessionId).some((entry) => match.test(JSON.stringify(entry))), 30_000, `an approval matching ${match}`);
  const approval = pendingInteractions(host, sessionId).find((entry) => match.test(JSON.stringify(entry)))!;
  assert.equal(approval.payload.kind, "permission");
  const once = approval.payload.options.find((option) => option.kind === "allowOnce");
  assert.ok(once, `an allow-once option: ${JSON.stringify(approval.payload.options)}`);
  const answered = await host.command("resolveInteraction", sessionId, { interactionId: approval.interactionId, answer: { optionId: once.optionId } });
  assert.equal(answered.status, "accepted", JSON.stringify(answered));
  return JSON.stringify(approval);
}

/** One agent process on the isolated home: the desktop Local Host's stdio peer. */
export function startAgent(home: Awaited<ReturnType<typeof createAcpHome>>) {
  const host = new FakeHost();
  // Approvals are answered through the v4 interaction, as the desktop does.
  host.heldServerRequestMethods.add(orvletProtocolMethods.interactionRequestPermission);
  // A separate OS process (the real agent on its stdio), so nothing in memory survives a restart.
  const child = spawn(TSX, [AGENT_FIXTURE], { cwd: home.workspace, env: home.env, stdio: ["pipe", "pipe", "ignore"], detached: true });
  const exited = once(child, "exit").catch(() => undefined);
  host.input.pipe(child.stdin!);
  child.stdout!.pipe(host.output);
  return {
    host,
    pid: child.pid!,
    /** Waits until the agent answers (a cold start compiles the CLI sources first). */
    ready: async () => {
      const answered = await host.call(orvletProtocolMethods.runtimeCapabilities, {}, 150_000);
      assert.equal(answered.error, undefined, JSON.stringify(answered.error));
    },
    /**
     * Closes the agent's input (it shuts down); its process group is killed if it has not exited in
     * 15 s. Resolves how it ended.
     */
    stop: async (): Promise<"exited" | "killed"> => {
      const started = Date.now();
      let killed = false;
      host.input.end();
      const timer = setTimeout(() => {
        killed = true;
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }, 15_000);
      await exited;
      clearTimeout(timer);
      trace("agent process stopped", { pid: child.pid, how: killed ? "killed" : "exited", ms: Date.now() - started });
      return killed ? "killed" : "exited";
    },
  };
}

/** The Host answers the agent's automation requests with its real handler and AutomationService. */
export function serveAutomationRequests(host: FakeHost, workspace: { workspacePath: string }, automationService: AutomationService) {
  // The Host's probe of the agent's capabilities goes to the real agent over the same stream.
  const probeClient = {
    request: (async (method: string, params: unknown, schema: { parse(value: unknown): unknown }) => {
      const response = await host.call(method, params);
      if (response.error) throw Object.assign(new Error(JSON.stringify(response.error)), response.error);
      return schema.parse(response.result);
    }) as never,
  };
  const methods = [
    orvletProtocolMethods.automationCreate,
    orvletProtocolMethods.automationList,
    orvletProtocolMethods.automationCheckTaskBinding,
    orvletProtocolMethods.automationUpdate,
    orvletProtocolMethods.automationDelete,
  ];
  const handled: string[] = [];
  for (const method of methods) {
    host.serverResponders.set(
      method,
      (params) =>
        new Promise((resolve, reject) => {
          handled.push(method);
          void handleAutomationProtocolRequest({ id: handled.length, method, params } as unknown as OrvletProtocolRequest, {
            workspace,
            automationService,
            // The sidebar label (task index) is not part of this check.
            taskIndexRepo: { getTaskMeta: async () => null, syncTaskMeta: async () => undefined },
            resolveFieldSupport: () => resolveAutomationProtocolFieldSupport(probeClient),
            client: {
              respond: async (_id, result) => resolve(result),
              respondError: async (_id, error) => reject(error),
              request: probeClient.request,
            },
          });
        }),
    );
  }
  return handled;
}

/**
 * The Host side of one run delivery: the task operations deliverCronRunPrompt calls, sent as the
 * services task adapter sends them (session/resume, v4 switchModelConfig/switchCollaborationMode
 * with CAS retry, v4 sendText with the run's automation id and mutation-tool denylist).
 */
export function hostTaskBridge(host: FakeHost, calls: string[]) {
  const send = async (envelope: CommandEnvelope): Promise<CommandAck> => {
    const response = await host.call("v4/command", envelope);
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    return response.result as CommandAck;
  };
  return {
    async createTask(): Promise<never> {
      throw new Error("A run of an automation bound to a task never creates a task.");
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
export async function startScheduler(dbPath: string, clock: { now: number }) {
  const source = await readFile(new URL("../../packages/desktop/src/scheduler/index.ts", import.meta.url), "utf8");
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
          resolveAutomationRunPrompt,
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
      if (name === "./automationWebhookSecretBridge.js") return webhookSecretBridgeModule;
      if (name === "./manualClaimRelease.js") return manualClaimReleaseModule;
      if (name === "./nextRun.js") return nextRunModule;
      if (name === "./idleTaskScheduling.js") return idleTaskSchedulingModule;
      if (name === "./contextOperationRecovery.js") return contextOperationRecoveryModule;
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

export function readAgentDataEntry(file: string, key: string): { value: unknown } | undefined {
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    const row = database.prepare("SELECT value FROM entries WHERE key = ?").get(key) as { value: string } | undefined;
    return row ? { value: JSON.parse(row.value) } : undefined;
  } finally {
    database.close();
  }
}

