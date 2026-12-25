import {
  SessionEventType,
  getCurrentModelInvocationContext,
  type Model,
  type ModelNetworkStatusEvent,
  type ModelStatusSink,
} from "@orvlet/contracts";
import { withModelInvocationContext } from "../../runtime/model-invocation-wrapper.js";
import type { ToolExecutionContext } from "../types.js";

/**
 * The tool's internal model requires exporting the default state.
 *
 * `statusSink` is not the responsibility of every call site — WebSearch remembers to set it, WebFetch does not.
 * A request without a sink is the same as access to the gate, the same line, but the runner's queued / admitted / 429 events do not go out:
 * the executor deadline does not know what to stop (check 18); the next WebFetch waits in the queue for 20–45 s, after
 * 60 s it is cancelled, with the error `queuedMs: 0`; the driver cannot see that the agent is waiting.
 * The same settlement as the access port: the default value connects **the boundary** and does not remember the call site — the executor handler of
 * `context.model` first layer, when there is no call-site sink, adds the session event export; a call site with its own setup remains as is.
 */
export function createToolModelStatusSink(
  context: Pick<ToolExecutionContext, "emitEvent" | "sessionId" | "turnId" | "traceId">,
): ModelStatusSink | undefined {
  if (!context.emitEvent) return undefined;

  return {
    publish: async (statusEvent: ModelNetworkStatusEvent) => {
      await context.emitEvent?.({
        id: crypto.randomUUID() as never,
        sessionId: context.sessionId,
        turnId: context.turnId,
        type: SessionEventType.ModelNetworkStatus,
        timestamp: new Date(),
        traceId: context.traceId,
        sequenceNumber: 0,
        payload: statusEvent,
      });
    },
  };
}

/** When the call site does not set `statusSink`, supplement the default output; settings remain reserved (the default value is not overridden at the call layer). */
export function withDefaultToolModelStatusSink(
  model: Model | undefined,
  sink: ModelStatusSink | undefined,
): Model | undefined {
  if (model === undefined || sink === undefined) return model;
  return withModelInvocationContext(model, () =>
    getCurrentModelInvocationContext()?.statusSink === undefined ? { statusSink: sink } : {},
  );
}
