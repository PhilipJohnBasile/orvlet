// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Host-level observation of plan (todo) changes for plan-step commits (specs/auto-commit.md, "Plan
// steps"). While a local turn runs, the Host itself listens to the session's agent events, so the
// engine learns of every TodoWrite whether or not a task view is open. This is a separate listener
// on the agent service: it adds nothing to the task adapter's streams, so nothing reaches a view twice.
import type { IDisposable } from "@orvlet/rpc";
import { isMainAgentToolProjectionSource, isRemoteWorkspaceIdentity } from "@orvlet/shared";
import type { IOrvletAgentService } from "./../orvlet-agent/orvletAgent.js";
import type { OrvletTaskIndexSyncer } from "../orvlet-agent/orvletTaskIndexSyncer.js";
import type { PlanStepCommitEngine, PlanStepInput } from "./planStepCommitService.js";

export interface PlanStepBindingOptions {
  /** Whether plan-step commits are on for the project (read once per turn). */
  enabled: (workspace: { workspacePath: string; workspaceIdentity?: string }) => Promise<boolean>;
  log?: (level: "info" | "warn", message: string, details?: Record<string, unknown>) => void;
}

/** Connects the Local Host's turn facts and the agent's TodoWrite events to the plan-step engine. */
export function bindPlanStepsToTaskIndex(
  taskIndexSyncer: Pick<OrvletTaskIndexSyncer, "onSessionTurnStarted" | "onSessionTerminalEvent">,
  agentService: Pick<IOrvletAgentService, "onDynamicSessionEvent">,
  engine: Pick<PlanStepCommitEngine, "planUpdated">,
  options: PlanStepBindingOptions,
): void {
  const log = options.log ?? (() => {});
  const observers = new Map<string, IDisposable>();
  const seeded = new Set<string>();
  const key = (target: { workspacePath: string; workspaceIdentity?: string; sessionId: string }) =>
    `${target.workspaceIdentity?.trim() || target.workspacePath}\u0000${target.sessionId}`;

  taskIndexSyncer.onSessionTurnStarted(({ target }) => {
    const identity = target.workspaceIdentity?.trim();
    if (identity && (identity !== target.workspacePath || isRemoteWorkspaceIdentity(identity))) return;
    const id = key(target);
    if (observers.has(id)) return;
    // Reserved synchronously so a second start event cannot add a second listener.
    const reservation: IDisposable = { dispose() {} };
    observers.set(id, reservation);
    void options
      .enabled(target)
      .then((enabled) => {
        if (!enabled || observers.get(id) !== reservation) {
          if (observers.get(id) === reservation) observers.delete(id);
          return;
        }
        const subscription = agentService.onDynamicSessionEvent({
          workspacePath: target.workspacePath,
          ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
          sessionId: target.sessionId,
          deliveryKind: "desktop-continuous",
          includeSnapshot: false,
        })((event) => {
          if (event.type !== "session.event" || event.event.type !== "tool.updated") return;
          const payload = event.event.payload as Record<string, unknown> | undefined;
          if (!payload || payload.kind !== "result" || !isMainAgentToolProjectionSource(payload)) return;
          // The TodoWrite result carries the plan it stored (and the one it replaced); the scheduled
          // call omits its input.
          const result = readTodoResult(payload.result);
          if (!result) return;
          const sessionTarget = {
            workspacePath: target.workspacePath,
            ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
            sessionId: target.sessionId,
          };
          // The first plan seen for a session starts from the plan it replaced, so a step already
          // in progress is not mistaken for one that was never seen starting.
          if (!seeded.has(id)) {
            seeded.add(id);
            if (result.previous.length > 0) engine.planUpdated(sessionTarget, result.previous);
          }
          engine.planUpdated(sessionTarget, result.current);
        });
        observers.set(id, subscription);
      })
      .catch((error: unknown) => {
        observers.delete(id);
        log("warn", "plan step observation could not start", { error: String(error) });
      });
  });
  taskIndexSyncer.onSessionTerminalEvent(({ target }) => {
    const id = key(target);
    const observer = observers.get(id);
    observers.delete(id);
    observer?.dispose();
  });
}

function readSteps(value: unknown): PlanStepInput[] | null {
  if (!Array.isArray(value)) return null;
  const steps: PlanStepInput[] = [];
  for (const item of value) {
    const record = item as { content?: unknown; status?: unknown } | null;
    if (!record || typeof record.content !== "string" || !record.content.trim()) return null;
    if (record.status !== "pending" && record.status !== "in_progress" && record.status !== "completed") return null;
    steps.push({ title: record.content.trim(), status: record.status });
  }
  return steps;
}

/** The plan a successful TodoWrite result reports: `{ "oldTodos": [...], "todos": [...] }` as JSON text. */
function readTodoResult(result: unknown): { previous: PlanStepInput[]; current: PlanStepInput[] } | null {
  const record = result as { success?: unknown; content?: unknown } | null;
  if (!record || record.success !== true || typeof record.content !== "string" || !record.content.includes("\"todos\"")) return null;
  try {
    const parsed = JSON.parse(record.content) as { todos?: unknown; oldTodos?: unknown };
    const current = readSteps(parsed.todos);
    if (!current) return null;
    return { current, previous: readSteps(parsed.oldTodos) ?? [] };
  } catch {
    return null;
  }
}
