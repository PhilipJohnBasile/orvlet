// Ports of the task loop owner (specs/task-loops.md). The manager depends only on these, so tests
// drive it with fakes and the Host wires the real task, agent and check services.
import type { Event } from "@orvlet/rpc";
import type { OrvletStreamEvent, TraceId, RepairReceipt, RepairSourceObservation, RepairBoundaryResult, RepairPromptOwner } from "@orvlet/shared";
import type { OrvletTaskTerminalOutcome } from "#src/session/orvletTaskService.js";
import type { CheckSandboxResolution, SuccessCheckRequest, SuccessCheckResult } from "#src/recipes/successCheckRunner.js";

export interface TaskLoopTaskRef {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

/**
 * Everything a loop may do to its task. There is deliberately no way to set the mode, answer a
 * permission request or pass a model or tool list: a loop can never escalate (specs/task-loops.md
 * "Permissions").
 */
export interface TaskLoopTaskPort {
  sendPrompt(params: {
    taskId: string;
    traceId: TraceId;
    content: string;
    clientMode: "desktop-continuous";
    repairOwner?: RepairPromptOwner;
  }): Promise<void>;
  onTerminalOutcome(taskId: string): Event<OrvletTaskTerminalOutcome>;
  onTaskEvent(ref: TaskLoopTaskRef): Event<OrvletStreamEvent>;
  /**
   * Whether the task waits for an approval or answer, from the task list summary the sidebar uses
   * (stream permission events carry no input id, so this is the reliable signal).
   */
  onPendingInteraction(ref: TaskLoopTaskRef): Event<boolean>;
  /** The text of the task's last assistant message (synthetic parts left out). */
  readLastAssistantText(ref: TaskLoopTaskRef): Promise<string>;
  /** Everything the task used so far, from the runtime's usage store. */
  readUsage(ref: TaskLoopTaskRef): Promise<{ tokens: number; costUsd: number | null }>;
  /** The task's current permission mode id, or null when it cannot be read. */
  readMode(ref: TaskLoopTaskRef): Promise<string | null>;
}

export type TaskLoopRuleDecision = { behavior: "deny" | "ask" | "allow" | "none"; rule?: string };

export interface TaskLoopCheckPort {
  /** The project's Bash rule that decides this command (the runtime's own rule policy). */
  testRule(ref: TaskLoopTaskRef, command: string): Promise<TaskLoopRuleDecision>;
  resolveSandbox(ref: TaskLoopTaskRef): Promise<CheckSandboxResolution>;
  run(request: SuccessCheckRequest): Promise<SuccessCheckResult>;
}

export interface TaskLoopReceiptPort {
  readBoundary(ref: TaskLoopTaskRef): Promise<RepairBoundaryResult>;
  observeSource(ref: TaskLoopTaskRef): Promise<RepairSourceObservation>;
  append(ref: TaskLoopTaskRef, receipt: RepairReceipt, assertCurrent: () => void): Promise<void>;
}

export interface TaskLoopTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const realTaskLoopTimers: TaskLoopTimers = {
  setTimeout: (callback, ms) => {
    const handle = setTimeout(callback, ms);
    handle.unref?.();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};
