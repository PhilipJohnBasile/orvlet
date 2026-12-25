import type { RuntimeCommand } from "../command-queue.js";
import { supportsInteractiveTerminals, type TurnStopRequestedPayload } from "@orvlet/contracts";
import { SessionEventType, createSessionEvent } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type {
  ActiveForegroundExecutionState,
  StopActiveForegroundExecutionOptions,
  StopActiveForegroundExecutionResult,
} from "../types.js";

export function beginForegroundExecution(
  this: AgentRuntimeInternal,
  command: RuntimeCommand,
): ActiveForegroundExecutionState {
  const controller = new AbortController();
  const parentAbortSignal = runtimeCommandAbortSignal(command);
  const abortFromParent = (): void => {
    controller.abort(parentAbortSignal?.reason);
  };
  if (parentAbortSignal?.aborted) {
    abortFromParent();
  } else {
    parentAbortSignal?.addEventListener("abort", abortFromParent, { once: true });
  }
  const state: ActiveForegroundExecutionState = {
    controller,
    disposeParentAbort: () => {
      parentAbortSignal?.removeEventListener("abort", abortFromParent);
    },
    foregroundExecutionId: String(command.id),
    preserveQueueAutoDrainOnCancel: false,
  };
  // previous Stop Only holding bootstrap The external controller, while goal verifier/continuation
  // It is over normal turn The life cycle. cancellation area must cover the whole runtime command, can be in two stages
  // The border station is still in the same front station.
  this.activeForegroundExecution = state;
  return state;
}

export function finishForegroundExecution(
  this: AgentRuntimeInternal,
  state: ActiveForegroundExecutionState,
): void {
  state.disposeParentAbort();
  if (this.activeForegroundExecution === state) {
    this.activeForegroundExecution = undefined;
  }
}

function runtimeCommandAbortSignal(command: RuntimeCommand): AbortSignal | undefined {
  if (
    command.mode === "prompt" ||
    command.mode === "target-continuation" ||
    command.mode === "target-continuation-loop"
  ) {
    return command.options?.abortSignal;
  }
  return undefined;
}

export function stopActiveForegroundExecution(
  this: AgentRuntimeInternal,
  options: StopActiveForegroundExecutionOptions = {},
): StopActiveForegroundExecutionResult {
  const active = this.activeForegroundExecution;
  if (!active || active.controller.signal.aborted) {
    return { kind: "idle" };
  }
  if (
    options.expectedForegroundExecutionId !== undefined &&
    options.expectedForegroundExecutionId !== active.foregroundExecutionId
  ) {
    return {
      kind: "mismatch",
      activeForegroundExecutionId: active.foregroundExecutionId,
    };
  }
  // sendQueuedNow The internal capture of the past with the user manually Stop Sharing the same cancelled,
  // turn catch Therefore, take queueAutoDrain Closed. fix the map on the current foreground
  // execution Make sure that it is late after overtime TurnComplete It can still retain the authorisation of the original team.
  active.preserveQueueAutoDrainOnCancel = options.preserveQueueAutoDrainOnCancel === true;
  active.stopOrigin = options.origin ?? "user";
  // The stop request is appended before the abort, so it reaches the projection ahead of the turn's end
  // (specs/stop.md, "Feedback"); the projection ignores it once the run has ended anyway.
  const activeTurnId = this.activeTurn?.turnId ? String(this.activeTurn.turnId) : undefined;
  const stopRequestRecorded = options.recordStopRequest === true
    ? appendStopRequested(this, active.foregroundExecutionId)
    : undefined;
  active.controller.abort(new Error(options.reason ?? "foreground execution stopped"));
  stopSessionTerminals(this);
  return {
    kind: "stopped",
    foregroundExecutionId: active.foregroundExecutionId,
    ...(activeTurnId ? { turnId: activeTurnId } : {}),
    ...(stopRequestRecorded ? { stopRequestRecorded } : {}),
  };
}

function appendStopRequested(runtime: AgentRuntimeInternal, foregroundExecutionId: string): Promise<void> {
  const activeTurn = runtime.activeTurn;
  const traceContext = activeTurn?.traceContext ?? runtime.rootTraceContext;
  const payload: TurnStopRequestedPayload = { foregroundExecutionId };
  const event = createSessionEvent(SessionEventType.TurnStopRequested, runtime.sessionId, payload, {
    traceId: traceContext.traceId,
    ...(activeTurn ? { turnId: activeTurn.turnId } : {}),
  });
  return runtime.appendEvent(event, traceContext).catch((error: unknown) => {
    // Without the event the projection stays "stoppable"; the stop itself is not affected.
    runtime.logger?.warn("Recording the stop request failed", {
      error: error instanceof Error ? error.message : String(error),
      event: "runtime.stop_request.record_failed",
      module: "core.runtime",
    });
  });
}

/**
 * Stop ends the task's interactive terminal sessions too (specs/interactive-terminals.md): nobody
 * drives them once the run stops. Background commands keep their own lifecycle.
 */
export function stopSessionTerminals(runtime: AgentRuntimeInternal): void {
  const port = runtime.executionPort;
  if (!supportsInteractiveTerminals(port)) return;
  void port.stopInteractiveTerminals(String(runtime.sessionId)).catch((error: unknown) => {
    runtime.logger?.warn("Stopping interactive terminals failed", {
      error: error instanceof Error ? error.message : String(error),
      event: "runtime.interactive_terminals.stop_failed",
      module: "core.runtime",
    });
  });
}

/**
 * A run that fails (an error that is not the user's Stop) ends the task's interactive terminals as well (row 2905):
 * the agent that started them is gone, so nothing may keep running on its behalf. A Stop already did this; background
 * commands keep their own lifecycle. Returns whether terminals were asked to stop.
 */
export function stopTerminalsAfterFailedRun(runtime: AgentRuntimeInternal, state: ActiveForegroundExecutionState): boolean {
  if (state.controller.signal.aborted) return false;
  if (!supportsInteractiveTerminals(runtime.executionPort)) return false;
  runtime.logger?.info?.("Stopping interactive terminals after a failed run", {
    event: "runtime.interactive_terminals.stop_after_failure",
    module: "core.runtime",
  });
  stopSessionTerminals(runtime);
  return true;
}

export function getActiveForegroundExecutionId(this: AgentRuntimeInternal): string | undefined {
  return this.activeForegroundExecution?.foregroundExecutionId;
}
