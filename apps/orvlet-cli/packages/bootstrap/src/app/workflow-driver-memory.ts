import type { AgentRuntime, TurnResult } from "@orvlet/core";
import { refToString, type InstanceRef, type WorkflowReportSink } from "@orvlet/dynamic-workflow";
import type { AgentRuntimeWorkflowDriverDeps, SessionState } from "./workflow-driver-types.js";

/**
 * Waits for a free provider slot (when the provider has a Parallel requests limit) and for memory
 * before an actor's turn when its model is served from this Mac
 * (specs/local-model-agent-aids.md "Memory admission for local subagents"). While it waits the
 * actor shows `waiting` with cause `memory`; the first model request of the turn reports it as
 * executing again. Aborting the actor rejects the wait like a cancelled turn.
 */
export async function admitActorMemory(input: {
  deps: Pick<AgentRuntimeWorkflowDriverDeps, "logger" | "runId">;
  sink: Pick<WorkflowReportSink, "askWaiting">;
  state: SessionState;
  instance: InstanceRef;
  signal: AbortSignal | undefined;
}): Promise<{ release(): void } | undefined> {
  const { deps, instance, sink, state } = input;
  const runtime: Partial<Pick<AgentRuntime, "admitSessionModelMemory">> = state.runtime;
  if (typeof runtime.admitSessionModelMemory !== "function") return undefined;
  const isCurrent = () => {
    const current = state.currentInstance;
    return (
      !state.cancelled &&
      !state.accepted &&
      current !== undefined &&
      refToString(current) === refToString(instance)
    );
  };
  return await runtime.admitSessionModelMemory({
    ...(input.signal ? { signal: input.signal } : {}),
    // A provider with a Parallel requests limit (specs/local-model-agent-aids.md "Parallel
    // request slots"): the actor shows `waiting` with cause `slot` until one is free.
    onSlotWaiting: (status) => {
      deps.logger?.info?.("Dynamic workflow actor is waiting for a free slot before its turn", {
        runId: deps.runId,
        instance: refToString(instance),
        provider: status.providerKey,
        limit: status.limit,
        position: status.position,
      });
      if (isCurrent()) sink.askWaiting(instance, { cause: "slot" });
    },
    onWaiting: (status) => {
      deps.logger?.info?.("Dynamic workflow actor is waiting for memory before its turn", {
        runId: deps.runId,
        instance: refToString(instance),
        model: status.modelKey,
        estimateBytes: status.estimateBytes,
        freeBytes: status.freeBytes,
      });
      if (isCurrent()) sink.askWaiting(instance, { cause: "memory" });
    },
  });
}

/** One actor turn: memory admission (when gated), then the runtime's turn; the ticket is released when it ends. */
export async function executeActorTurn(input: {
  deps: Pick<AgentRuntimeWorkflowDriverDeps, "logger" | "runId">;
  sink: Pick<WorkflowReportSink, "askWaiting">;
  state: SessionState;
  instance: InstanceRef;
  input: string;
  epilogueStart: number;
}): Promise<TurnResult> {
  const signal = input.state.abortController?.signal;
  const ticket = await admitActorMemory({ ...input, signal });
  try {
    return await input.state.runtime.executeTurn(input.input, undefined, {
      ...(signal ? { abortSignal: signal } : {}),
      epilogueStart: input.epilogueStart,
    });
  } finally {
    ticket?.release();
  }
}
