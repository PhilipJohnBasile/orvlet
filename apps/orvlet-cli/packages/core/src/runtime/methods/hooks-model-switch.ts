// Model-switch and interrupt hooks (specs/hooks.md, "Model switches" and "Interrupts").
// PreModelSwitch can block a change of the task's model before anything is applied;
// PostModelSwitch adds context after it; Interrupt observes a turn the user stopped.
import {
  HookEventName,
  traceContextToLogContext,
  type ModelSelection,
  type TraceContext,
} from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../internal.js";
import type { RuntimeMessageEntry } from "../../agent/message-history.js";
import { noteModelSwitchForContextFit } from "./model-switch-context-fit.js";
import type { ModelSwitchAdmission, ModelSwitchHookInput } from "../runtime-method-types.js";
export type { ModelSwitchAdmission, ModelSwitchHookInput } from "../runtime-method-types.js";

const ALLOWED: ModelSwitchAdmission = { allowed: true };

export function modelSelectionLabel(selection: Pick<ModelSelection, "providerId" | "modelId">): string {
  return `${selection.providerId}/${selection.modelId}`;
}

/** A switch changes the provider or the model; a reasoning level change alone is not one. */
export function isModelSwitch(
  from: ModelSelection | undefined,
  to: ModelSelection,
): from is ModelSelection {
  return from !== undefined && (from.providerId !== to.providerId || from.modelId !== to.modelId);
}

/** Runs PreModelSwitch hooks; a blocking hook keeps the current model. A hook failure never blocks. */
export async function admitSessionModelSwitch(
  this: AgentRuntimeInternal,
  input: ModelSwitchHookInput,
): Promise<ModelSwitchAdmission> {
  const { from, to } = input;
  if (!this.hookRunner || !isModelSwitch(from, to)) return ALLOWED;
  const traceContext = input.traceContext ?? this.rootTraceContext;
  const toModel = modelSelectionLabel(to);
  try {
    const result = await this.hookRunner.run(
      {
        agentName: this.config.agentName,
        cwd: this.workingDirectory,
        fromModel: modelSelectionLabel(from),
        hookEventName: HookEventName.PreModelSwitch,
        mode: this.getMode(),
        sessionId: this.sessionId,
        source: input.source,
        timestamp: new Date().toISOString(),
        toModel,
        traceId: traceContext.traceId,
        turnId: traceContext.turnId,
      },
      { matchValue: toModel, signal: input.signal },
    );
    if (result.blockRequested || result.preventContinuation) {
      const reason = result.stopReason?.trim() || "Blocked by a PreModelSwitch hook";
      this.logger?.info("Model switch blocked by a hook", {
        ...traceContextToLogContext(traceContext),
        event: "hook.model_switch.blocked",
        module: "core.hooks",
        source: input.source,
        status: "completed",
        toModel,
      });
      return { allowed: false, reason };
    }
  } catch (error) {
    this.logger?.warn("PreModelSwitch hook run failed", {
      ...traceContextToLogContext(traceContext),
      error: error instanceof Error ? error.message : String(error),
      event: "hook.model_switch.failed",
      module: "core.hooks",
    });
  }
  return ALLOWED;
}

/**
 * Runs PostModelSwitch hooks after the switch was applied. Their context waits for the next model
 * request (`flushModelSwitchHookContext`): a switch between turns happens before the conversation
 * is built, so it cannot be added to the history directly.
 */
export async function completeSessionModelSwitch(
  this: AgentRuntimeInternal,
  input: ModelSwitchHookInput,
): Promise<void> {
  const { from, to } = input;
  // Every applied switch, with or without hooks: the next regular turn checks that the context
  // fits the new model (specs/model-context-compaction.md, "Switching to a smaller model").
  if (isModelSwitch(from, to)) noteModelSwitchForContextFit(this, from, to);
  if (!this.hookRunner || !isModelSwitch(from, to)) return;
  const traceContext = input.traceContext ?? this.rootTraceContext;
  const toModel = modelSelectionLabel(to);
  try {
    const result = await this.hookRunner.run(
      {
        agentName: this.config.agentName,
        cwd: this.workingDirectory,
        fromModel: modelSelectionLabel(from),
        hookEventName: HookEventName.PostModelSwitch,
        mode: this.getMode(),
        sessionId: this.sessionId,
        source: input.source,
        timestamp: new Date().toISOString(),
        toModel,
        traceId: traceContext.traceId,
        turnId: traceContext.turnId,
      },
      { matchValue: toModel, signal: input.signal },
    );
    if (result.additionalContexts.length > 0) {
      this.pendingModelSwitchHookContexts = [
        ...(this.pendingModelSwitchHookContexts ?? []),
        ...result.additionalContexts,
      ];
    }
  } catch (error) {
    this.logger?.warn("PostModelSwitch hook run failed", {
      ...traceContextToLogContext(traceContext),
      error: error instanceof Error ? error.message : String(error),
      event: "hook.model_switch.failed",
      module: "core.hooks",
    });
  }
}

/** Adds waiting PostModelSwitch context to the conversation; the entry is returned once. */
export function flushModelSwitchHookContext(
  runtime: AgentRuntimeInternal,
): RuntimeMessageEntry | undefined {
  const pending = runtime.pendingModelSwitchHookContexts ?? [];
  if (pending.length === 0) return undefined;
  runtime.pendingModelSwitchHookContexts = [];
  return runtime.injectHookAdditionalContextIntoMessageHistory(HookEventName.PostModelSwitch, pending);
}

/**
 * Starts Interrupt hooks for a top-level turn the user stopped. Not awaited: a slow hook never
 * delays the stop or the next turn; each hook is still bounded by its timeout.
 */
export function startInterruptHooks(
  runtime: AgentRuntimeInternal,
  input: { trigger: "stop" | "send_now"; phase: string; traceContext: TraceContext },
): Promise<void> | undefined {
  const hookRunner = runtime.hookRunner;
  if (!hookRunner || runtime.shuttingDown || runtime.config.taskType === "subagent_child") {
    return undefined;
  }
  return hookRunner
    .run(
      {
        agentName: runtime.config.agentName,
        cwd: runtime.workingDirectory,
        hookEventName: HookEventName.Interrupt,
        mode: runtime.getMode(),
        phase: input.phase,
        sessionId: runtime.sessionId,
        timestamp: new Date().toISOString(),
        traceId: input.traceContext.traceId,
        trigger: input.trigger,
        turnId: input.traceContext.turnId,
      },
      { matchValue: input.trigger },
    )
    .then(
      () => undefined,
      (error: unknown) => {
        runtime.logger?.warn("Interrupt hook run failed", {
          ...traceContextToLogContext(input.traceContext),
          error: error instanceof Error ? error.message : String(error),
          event: "hook.interrupt.failed",
          module: "core.hooks",
        });
      },
    );
}
