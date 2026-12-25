// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Isolated read-only seat runner for 5x5 Cross-Lab Council (specs/cross-lab-5x5-council.md).
// Supports cloud models, local models (Orvlet Engine / Ollama / LM Studio), local agent profiles,
// and external CLI agents that enforce `executionRole: "read-only"`.
import { randomUUID } from "node:crypto";
import { isRemoteWorkspaceIdentity, resolveWorkspaceKey, type TraceId } from "@orvlet/shared";
import { CROSS_LAB_READ_ONLY_TOOLS } from "@orvlet/shared/model-comparisons";
import type { IExternalAgentService } from "../external-agents/externalAgents.js";
import type { IOrvletTaskService, OrvletTaskTerminalOutcome } from "../session/orvletTaskService.js";

const DEFAULT_SEAT_TIMEOUT_MS = 10 * 60_000;
const FILE_PATH_REF_RE = /\b(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8}\b/gu;

export interface ReadOnlyCouncilSeatRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  parentTaskId?: string;
  selection: { providerId: string; modelId: string; options?: { reasoningLevel: string } };
  agentProfile?: string;
  /** Re-enter an existing Wave-1 task so Wave 2 keeps full workspace context & transcript continuity. */
  existingTaskId?: string;
  prompt: string;
  signal: AbortSignal;
  timeoutMs?: number;
}

export interface ReadOnlyCouncilSeatResult {
  taskId: string;
  text: string;
  filesInspected: string[];
  usage?: { inputTokens?: number; outputTokens?: number };
}

export type ReadOnlyCouncilSeatRunner = (
  request: ReadOnlyCouncilSeatRequest,
) => Promise<ReadOnlyCouncilSeatResult>;

export interface ReadOnlyCouncilTaskPort {
  createTask: IOrvletTaskService["createTask"];
  sendPrompt: IOrvletTaskService["sendPrompt"];
  getTaskSnapshot: IOrvletTaskService["getTaskSnapshot"];
  stopGeneration: IOrvletTaskService["stopGeneration"];
  onDynamicTaskTerminalOutcome: IOrvletTaskService["onDynamicTaskTerminalOutcome"];
}

function extractInspectedFiles(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(FILE_PATH_REF_RE)) {
    const candidate = match[0];
    if (!candidate || candidate.startsWith("http") || seen.has(candidate)) continue;
    seen.add(candidate);
    out.push(candidate);
    if (out.length >= 64) break;
  }
  return out;
}

/**
 * Checks whether an installed external agent can enforce Orvlet's read-only execution role.
 * Fails closed: agents without enforced read-only protocol support are never silently run with writes.
 */
export function isReadOnlyCapableExternalAgent(entry: {
  installed?: boolean;
  disabled?: boolean;
  blockedReason?: string;
  protocol?: string;
  endpoint?: string;
}): { ok: true } | { ok: false; reason: string } {
  if (!entry.installed) return { ok: false, reason: "This external agent is not installed on this computer." };
  if (entry.disabled) return { ok: false, reason: "This external agent is disabled in Settings → Coding agents." };
  if (entry.blockedReason) return { ok: false, reason: entry.blockedReason };
  if (entry.endpoint) return { ok: false, reason: "This external agent endpoint cannot enforce a read-only council role." };
  if (entry.protocol !== "cursor-local") {
    return {
      ok: false,
      reason: "This external agent cannot enforce read-only isolation yet. Choose a configured local/cloud model, an enforced read-only agent, or Text-Only mode.",
    };
  }
  return { ok: true };
}

/** No task/process state is owned here: tasks execute through IOrvletTaskService and its CommandInbox. */
export function createReadOnlyCouncilSeatRunner(options: {
  tasks: ReadOnlyCouncilTaskPort;
  agents?: Pick<IExternalAgentService, "listAgents">;
}): ReadOnlyCouncilSeatRunner {
  return async (request: ReadOnlyCouncilSeatRequest): Promise<ReadOnlyCouncilSeatResult> => {
    request.signal.throwIfAborted();
    if (isRemoteWorkspaceIdentity(request.workspaceIdentity?.trim() ?? "")) {
      throw new Error("Cross-Lab Council read-only seats run on this Mac only.");
    }
    const scope = {
      workspacePath: request.workspacePath,
      ...(request.workspaceIdentity?.trim() ? { workspaceIdentity: request.workspaceIdentity.trim() } : {}),
    };

    let taskId = request.existingTaskId;
    let priorAssistantCount = 0;

    if (taskId) {
      const priorSnapshot = await options.tasks.getTaskSnapshot({
        ...scope,
        taskId,
        messageLimit: 100,
        byteBudget: 1_000_000,
      });
      if (priorSnapshot) {
        priorAssistantCount = priorSnapshot.messages.filter((m) => m.role === "assistant").length;
      }
    } else if (request.selection.providerId === "external-agent") {
      if (!options.agents) {
        throw new Error("External agent discovery is unavailable in this Host.");
      }
      const listed = await options.agents.listAgents();
      const entry = listed.agents.find((agent) => agent.id === request.selection.modelId);
      if (!entry) {
        throw new Error(`External agent "${request.selection.modelId}" was not found.`);
      }
      const check = isReadOnlyCapableExternalAgent(entry);
      if (!check.ok) throw new Error(check.reason);
      const created = await options.tasks.createTask({
        ...scope,
        mode: "plan",
        externalAgent: { agentId: entry.id, useWorktree: false, executionRole: "read-only" },
        ...(request.parentTaskId ? { parentTaskId: request.parentTaskId } : {}),
        toolAllowlist: [...CROSS_LAB_READ_ONLY_TOOLS],
        deferPersistenceUntilFirstPrompt: true,
      });
      taskId = created.taskId;
    } else {
      const created = await options.tasks.createTask({
        ...scope,
        mode: "plan",
        modelSelection: {
          providerId: request.selection.providerId,
          modelId: request.selection.modelId,
          ...(request.selection.options ? { options: request.selection.options } : {}),
        },
        ...(request.agentProfile ? { agentProfile: request.agentProfile } : {}),
        ...(request.parentTaskId ? { parentTaskId: request.parentTaskId } : {}),
        toolAllowlist: [...CROSS_LAB_READ_ONLY_TOOLS],
        deferPersistenceUntilFirstPrompt: true,
      });
      taskId = created.taskId;
    }

    const traceId = randomUUID() as TraceId;
    const timeoutController = new AbortController();
    const timeout = setTimeout(
      () => timeoutController.abort(new Error("The council seat exceeded its time limit.")),
      request.timeoutMs ?? DEFAULT_SEAT_TIMEOUT_MS,
    );
    const signal = AbortSignal.any([request.signal, timeoutController.signal]);
    let subscription: { dispose(): void } | undefined;
    let onAbort: (() => void) | undefined;

    try {
      const completed = new Promise<OrvletTaskTerminalOutcome>((resolve, reject) => {
        subscription = options.tasks.onDynamicTaskTerminalOutcome(taskId)((outcome) => {
          if (outcome.taskId !== taskId || outcome.inputId !== traceId) return;
          if (
            outcome.workspacePath &&
            resolveWorkspaceKey({
              workspacePath: outcome.workspacePath,
              workspaceIdentity: outcome.workspaceIdentity,
            }) !== resolveWorkspaceKey(scope)
          ) {
            return;
          }
          resolve(outcome);
        });
        onAbort = () => reject(signal.reason ?? new Error("The council seat was stopped."));
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      });
      void completed.catch(() => {});
      signal.throwIfAborted();

      await options.tasks.sendPrompt({
        taskId,
        ...scope,
        traceId,
        content: request.prompt,
        clientMode: "desktop-continuous",
      });

      const outcome = await completed;
      if (outcome.outcome !== "succeeded") {
        throw new Error(outcome.error || "The council seat did not finish successfully.");
      }

      const snapshot = await options.tasks.getTaskSnapshot({
        ...scope,
        taskId,
        messageLimit: 100,
        byteBudget: 1_000_000,
      });
      if (!snapshot) throw new Error("The council seat transcript is no longer available.");
      const assistantMessages = snapshot.messages.filter((message) => message.role === "assistant");
      const freshMessages = assistantMessages.slice(priorAssistantCount);
      const selected = freshMessages.length > 0 ? freshMessages : assistantMessages.slice(-1);
      const text = selected.map((message) => message.content).join("\n\n").trim();
      if (!text) throw new Error("The council seat returned no text.");
      return {
        taskId,
        text,
        filesInspected: extractInspectedFiles(text),
      };
    } finally {
      clearTimeout(timeout);
      if (onAbort) signal.removeEventListener("abort", onAbort);
      subscription?.dispose();
      if (signal.aborted && taskId) {
        await options.tasks.stopGeneration({ ...scope, taskId }).catch(() => undefined);
      }
    }
  };
}
