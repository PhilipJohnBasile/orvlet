// Local Host implementation of ITaskLoopService (specs/task-loops.md): wires the loop owner to the
// task service, the agent (rules, messages) and the recipe check runner.
import { isAbsolute } from "node:path";
import {
  isRemoteWorkspaceIdentity,
  type OrvletConfigOption,
  type OrvletMessageWithParts,
  type OrvletTaskTokenUsageResult,
} from "@orvlet/shared";
import type { CommandSandboxSettingsView } from "@orvlet/shared/command-sandbox";
import type { IOrvletAgentService } from "#src/orvlet-agent/orvletAgent.js";
import type { IOrvletTaskService } from "#src/session/orvletTaskService.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import { resolveCheckSandbox, runSuccessCheck, type SuccessCheckRunner } from "#src/recipes/successCheckRunner.js";
import { describeRalphApproval, testStageRules } from "./ralphCheckApproval.js";
import { TaskLoopManager } from "./taskLoopManager.js";
import type { IGitService } from "#src/git/git.js";
import { createTaskLoopReceiptPort, readTaskLoopRepairHistory, type TaskLoopReceiptServices } from "./taskLoopReceipts.js";
import type { TaskLoopCheckPort, TaskLoopTaskPort, TaskLoopTaskRef, TaskLoopTimers } from "./taskLoopPorts.js";
import { createVerifiedFixFileStore, VerifiedFixMemory } from "./verifiedFixMemory.js";
import type { ITaskLoopService, TaskLoopWorkspaceRef } from "./taskLoops.js";

const LOCAL_ONLY = "Loops need a local project.";

export interface CreateTaskLoopServiceOptions {
  tasks: Pick<
    IOrvletTaskService,
    | "sendPrompt"
    | "onDynamicTaskTerminalOutcome"
    | "onDynamicTaskEvent"
    | "onDynamicWorkspaceEvent"
    | "getTaskConfigOptions"
    | "getTaskTokenUsage"
  >;
  agent: Pick<IOrvletAgentService, "readSessionMessages" | "testProjectPermissionRules"> &
    Partial<TaskLoopReceiptServices["agent"]>;
  git?: Pick<IGitService, "refresh" | "getLocalBranches"> & Partial<Pick<IGitService, "getDiff">>;
  /** Opt-in verified repair memory (specs/verified-repair-memory.md): off unless this says true. */
  verifiedRepairMemory?: { enabled: () => Promise<boolean>; directory: () => string };
  sandboxSettings: { get(request: unknown): Promise<CommandSandboxSettingsView> };
  runCheck?: SuccessCheckRunner;
  timers?: TaskLoopTimers;
}

export type TaskLoopServiceImpl = ITaskLoopService & { disposeAll(): void };

function workspaceKeyOf(ref: TaskLoopWorkspaceRef): string {
  if (!ref || typeof ref.workspacePath !== "string" || !isAbsolute(ref.workspacePath)) {
    throw new Error("A project folder is required.");
  }
  const identity = ref.workspaceIdentity?.trim();
  if (identity && (identity.startsWith("remote:") || isRemoteWorkspaceIdentity(identity))) {
    throw new Error(LOCAL_ONLY);
  }
  return identity || ref.workspacePath;
}

function withIdentity(ref: TaskLoopWorkspaceRef): { workspacePath: string; workspaceIdentity?: string } {
  return { workspacePath: ref.workspacePath, ...(ref.workspaceIdentity ? { workspaceIdentity: ref.workspaceIdentity } : {}) };
}

export function lastAssistantText(messages: readonly OrvletMessageWithParts[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.info.role !== "assistant") continue;
    const text = message.parts
      .flatMap((part) => (part.type === "text" && !part.synthetic ? [part.text] : []))
      .join("\n")
      .trim();
    if (text) return text;
  }
  return "";
}

export function modeFromConfigOptions(options: readonly OrvletConfigOption[]): string | null {
  const option = options.find((entry) => entry.id === "mode" || entry.category === "mode");
  return typeof option?.currentValue === "string" && option.currentValue ? option.currentValue : null;
}

export function usageFromResult(result: OrvletTaskTokenUsageResult): { tokens: number; costUsd: number | null } {
  // Cumulative recorded usage of the task and every subagent below it (`agents`, depth ≤ 16), else
  // of the task's own serving models; the top-level totalTokens is the latest context, not a running
  // total (specs/task-loops.md, "Budget"). Older Hosts without either list fall back to it.
  const rows = result.agents ?? result.models;
  const priced = (rows ?? []).filter((row) => typeof row.costUsd === "number");
  const cumulative = (rows ?? []).reduce((sum, row) => sum + row.inputTokens + row.outputTokens, 0);
  return {
    tokens: rows ? cumulative : result.totalTokens,
    costUsd: priced.length ? priced.reduce((sum, model) => sum + (model.costUsd ?? 0), 0) : null,
  };
}

export function createTaskLoopService(options: CreateTaskLoopServiceOptions): TaskLoopServiceImpl {
  const log = createServiceLogger("task-loops");
  const tasks: TaskLoopTaskPort = {
    sendPrompt: (params) => options.tasks.sendPrompt(params),
    onTerminalOutcome: (taskId) => options.tasks.onDynamicTaskTerminalOutcome(taskId),
    onTaskEvent: (ref) => options.tasks.onDynamicTaskEvent({ ...withIdentity(ref), taskId: ref.taskId, deliveryKind: "continuous" }),
    onPendingInteraction: (ref) => (listener: (pending: boolean) => void) =>
      options.tasks.onDynamicWorkspaceEvent(withIdentity(ref))((event) => {
        if (event.type !== "workspace_task_list_changed" || event.taskId !== ref.taskId || !event.taskMeta) return;
        listener(Boolean(event.taskMeta.pendingInteraction));
      }),
    readLastAssistantText: async (ref) =>
      lastAssistantText(await options.agent.readSessionMessages({ ...withIdentity(ref), sessionId: ref.taskId })),
    readUsage: async (ref) => usageFromResult(await options.tasks.getTaskTokenUsage({ ...withIdentity(ref), taskId: ref.taskId })),
    readMode: async (ref) => modeFromConfigOptions(await options.tasks.getTaskConfigOptions({ taskId: ref.taskId })),
  };
  const sandboxFor = async (ref: TaskLoopTaskRef) => resolveCheckSandbox(await options.sandboxSettings.get(withIdentity(ref)));
  const checks: TaskLoopCheckPort = {
    testRule: async (ref, command) => {
      const result = await options.agent.testProjectPermissionRules({ ...withIdentity(ref), command });
      const rule = result.rule ? `${result.rule.toolName}${result.rule.ruleContent ? `(${result.rule.ruleContent})` : ""}` : undefined;
      return { behavior: result.behavior, ...(rule ? { rule } : {}) };
    },
    resolveSandbox: sandboxFor,
    run: options.runCheck ?? runSuccessCheck,
  };
  const receiptAgent = options.agent.sendConversationCommandV4 && options.agent.conversationRepairReceiptsV4 && options.agent.conversationRepairBoundaryV4
    ? options.agent as TaskLoopReceiptServices["agent"] : undefined;
  const verifiedFixes = receiptAgent && options.verifiedRepairMemory
    ? new VerifiedFixMemory({
        store: createVerifiedFixFileStore(options.verifiedRepairMemory.directory),
        enabled: options.verifiedRepairMemory.enabled,
        readHistory: (ref) => readTaskLoopRepairHistory(receiptAgent, ref),
        ...(options.git?.getDiff ? { git: { getDiff: options.git.getDiff.bind(options.git) } } : {}),
        logger: { warn: (message, details) => log.warn(undefined, message, details), info: (message, details) => log.info(undefined, message, details) },
      })
    : undefined;
  const manager = new TaskLoopManager({
    ...(receiptAgent ? { receipts: createTaskLoopReceiptPort({ agent: receiptAgent, ...(options.git ? { git: options.git } : {}) }) } : {}),
    ...(verifiedFixes ? { verifiedFixes } : {}),
    tasks,
    checks,
    ...(options.timers ? { timers: options.timers } : {}),
    logger: {
      warn: (message, details) => log.warn(undefined, message, details),
      info: (message, details) => log.info(undefined, message, details),
    },
  });
  return {
    onDidChangeLoop: manager.onDidChangeLoop,
    async startLoop(request) {
      const workspaceKey = workspaceKeyOf(request);
      if (typeof request.taskId !== "string" || !request.taskId) throw new Error("A task is required.");
      return await manager.start({ ...request, workspaceKey });
    },
    async stopLoop(params) {
      return manager.stop(params.loopId);
    },
    async approveCheck(params) {
      return manager.approveCheck(params.loopId);
    },
    async listLoops(ref) {
      return manager.list(ref ? workspaceKeyOf(ref) : undefined);
    },
    async readRepairHistory(request) {
      workspaceKeyOf(request);
      if (!receiptAgent) throw new Error("This Host cannot read durable repair history.");
      return readTaskLoopRepairHistory(receiptAgent, { ...withIdentity(request), taskId: request.taskId });
    },
    async listVerifiedFixes(ref) {
      workspaceKeyOf(ref);
      return verifiedFixes ? verifiedFixes.list(withIdentity(ref)) : [];
    },
    async deleteVerifiedFix(params) {
      workspaceKeyOf(params);
      return { removed: verifiedFixes ? await verifiedFixes.delete(withIdentity(params), params.entryId) : false };
    },
    async forgetVerifiedFixes(params) {
      if (params?.workspace) workspaceKeyOf(params.workspace);
      return { removed: verifiedFixes ? await verifiedFixes.forget(params?.workspace ? withIdentity(params.workspace) : undefined) : 0 };
    },
    async describeCheck(request) {
      workspaceKeyOf(request);
      const ref: TaskLoopTaskRef = { ...withIdentity(request), taskId: request.taskId };
      const [mode, rule, sandbox] = await Promise.all([
        tasks.readMode(ref).catch(() => null),
        testStageRules(request.commands ?? [request.command], (command) => checks.testRule(ref, command)),
        sandboxFor(ref).catch((error: unknown) => ({ ok: false as const, reason: error instanceof Error ? error.message : String(error) })),
      ]);
      return describeRalphApproval({
        mode,
        rule,
        sandbox: sandbox.ok ? { ok: true, label: sandbox.sandbox.label } : sandbox,
      });
    },
    disposeAll() {
      manager.disposeAll();
    },
  };
}
