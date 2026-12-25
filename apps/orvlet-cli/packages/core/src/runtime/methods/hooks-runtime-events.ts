// Runtime event hooks (specs/hooks.md, "Runtime events"): PostCompact, CwdChanged, FileChanged,
// InstructionsLoaded, ConfigChange, WorkspaceFolderAdded, StopFailure, TaskCreated,
// ElicitationResult and PermissionDenied. They only observe: output is ignored, a failing or slow
// hook never delays or changes the task, and nothing is sent anywhere by Orvlet.
import {
  traceContextToLogContext,
  type HookInput,
  type TraceContext,
} from "@orvlet/contracts";
import type { CollaborationMode, HookRunner, Logger, SessionId } from "../deps.js";
import type { AgentRuntimeConfig } from "../types.js";

/** The parts of the runtime a runtime event hook reads; narrow so this module does not import internal.ts. */
export interface RuntimeEventHookHost {
  readonly hookRunner?: HookRunner;
  readonly shuttingDown: boolean;
  readonly config: AgentRuntimeConfig;
  readonly rootTraceContext: TraceContext;
  readonly logger?: Logger;
  readonly workingDirectory: string;
  readonly sessionId: SessionId;
  getMode(): CollaborationMode;
}

type BaseKeys = "agentName" | "cwd" | "mode" | "sessionId" | "timestamp" | "traceId" | "turnId";

export type RuntimeEventName =
  | "PostCompact"
  | "CwdChanged"
  | "FileChanged"
  | "InstructionsLoaded"
  | "ConfigChange"
  | "WorkspaceFolderAdded"
  | "StopFailure"
  | "TaskCreated"
  | "ElicitationResult"
  | "PermissionDenied";

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type RuntimeEventPayload = DistributiveOmit<
  Extract<HookInput, { hookEventName: RuntimeEventName }>,
  BaseKeys
>;

/**
 * Starts the hooks of a runtime event and returns their completion (never rejects). Not awaited by
 * callers that must not wait; each hook is still bounded by its timeout. Subagent children and a
 * closing session run nothing (the parent session owns the configured hooks).
 */
export function startRuntimeEventHook(
  runtime: RuntimeEventHookHost,
  payload: RuntimeEventPayload,
  options: { matchValue?: string; traceContext?: TraceContext; signal?: AbortSignal } = {},
): Promise<void> | undefined {
  const hookRunner = runtime.hookRunner;
  if (!hookRunner || runtime.shuttingDown || runtime.config.taskType === "subagent_child") {
    return undefined;
  }
  const traceContext = options.traceContext ?? runtime.rootTraceContext;
  const input = {
    ...payload,
    agentName: runtime.config.agentName,
    cwd: runtime.workingDirectory,
    mode: runtime.getMode(),
    sessionId: runtime.sessionId,
    timestamp: new Date().toISOString(),
    traceId: traceContext.traceId,
    turnId: traceContext.turnId,
  } as unknown as HookInput;
  return hookRunner
    .run(input, {
      ...(options.matchValue ? { matchValue: options.matchValue } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    })
    .then(
      () => undefined,
      (error: unknown) => {
        runtime.logger?.warn("Runtime event hook run failed", {
          ...traceContextToLogContext(traceContext),
          error: error instanceof Error ? error.message : String(error),
          event: "hook.runtime_event.failed",
          hookEventName: input.hookEventName,
          module: "core.hooks",
        });
      },
    );
}
