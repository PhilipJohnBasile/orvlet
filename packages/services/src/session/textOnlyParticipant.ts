// Transcript participants execute through the ordinary task facade and its CommandInbox.
import { randomUUID } from "node:crypto";
import { isRemoteWorkspaceIdentity, resolveWorkspaceKey, type TraceId } from "@orvlet/shared";
import type { IExternalAgentService } from "../external-agents/externalAgents.js";
import type { IOrvletTaskService, OrvletTaskTerminalOutcome } from "./orvletTaskService.js";

export interface TextOnlyParticipantRequest {
  agentId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  parentTaskId?: string;
  prompt: string;
  signal: AbortSignal;
}

/** No task/process state is owned here: subscriptions only await the exact admitted task input. */
export function createTextOnlyParticipantRunner(options: {
  tasks: IOrvletTaskService;
  agents: Pick<IExternalAgentService, "listAgents">;
}) {
  return async (request: TextOnlyParticipantRequest): Promise<{ text: string; usage?: { inputTokens: number; outputTokens: number } }> => {
    request.signal.throwIfAborted();
    if (isRemoteWorkspaceIdentity(request.workspaceIdentity?.trim() ?? "")) throw new Error("Transcript participants run on this Mac only.");
    const entry = (await options.agents.listAgents()).agents.find((agent) => agent.id === request.agentId);
    if (!entry?.installed || entry.disabled || entry.blockedReason || entry.protocol !== "pi-rpc" || (entry.args?.length ?? 0) > 0) {
      throw new Error(entry?.blockedReason || "This agent cannot enforce a text-only participant role on this computer.");
    }
    const scope = { workspacePath: request.workspacePath, ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}) };
    const created = await options.tasks.createTask({ ...scope, mode: "plan", externalAgent: { agentId: entry.id, useWorktree: false, executionRole: "text-only" },
      ...(request.parentTaskId ? { parentTaskId: request.parentTaskId } : {}), toolAllowlist: [], deferPersistenceUntilFirstPrompt: true });
    const traceId = randomUUID() as TraceId;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error("The participant exceeded its time limit.")), 30 * 60_000);
    const signal = AbortSignal.any([request.signal, controller.signal]);
    let subscription: { dispose(): void } | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const completed = new Promise<OrvletTaskTerminalOutcome>((resolve, reject) => {
        subscription = options.tasks.onDynamicTaskTerminalOutcome(created.taskId)((outcome) => {
          if (outcome.taskId !== created.taskId || outcome.inputId !== traceId) return;
          if (outcome.workspacePath !== scope.workspacePath || resolveWorkspaceKey({ workspacePath: outcome.workspacePath!, workspaceIdentity: outcome.workspaceIdentity }) !== resolveWorkspaceKey(scope)) return;
          resolve(outcome);
        });
        onAbort = () => reject(signal.reason ?? new Error("The participant was stopped."));
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      });
      // Attach a rejection handler before asynchronous admission, including an abort during send.
      void completed.catch(() => {});
      signal.throwIfAborted();
      await options.tasks.sendPrompt({ taskId: created.taskId, traceId, content: request.prompt, clientMode: "desktop-continuous" });
      const outcome = await completed;
      if (outcome.outcome !== "succeeded") throw new Error(outcome.error || "The participant did not finish successfully.");
      const snapshot = await options.tasks.getTaskSnapshot({ ...scope, taskId: created.taskId, messageLimit: 100, byteBudget: 1_000_000 });
      if (!snapshot) throw new Error("The participant result is no longer available.");
      const text = snapshot.messages.filter((message) => message.role === "assistant").map((message) => message.content).join("\n\n");
      if (!text.trim()) throw new Error("The participant returned no text.");
      // External usage may be unknown. Never turn a missing report into zero usage.
      return { text };
    } finally {
      clearTimeout(timeout);
      if (onAbort) signal.removeEventListener("abort", onAbort);
      subscription?.dispose();
      if (signal.aborted) await options.tasks.stopGeneration({ ...scope, taskId: created.taskId });
    }
  };
}
