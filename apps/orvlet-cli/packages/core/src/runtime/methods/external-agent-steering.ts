// Kiro/native guide dispatch reuses the runtime's admitted input and persistence owner.
import type { PendingTurnInput, SessionEvent, TraceContext, TurnId } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { ActiveTurnSteeringState } from "../types.js";

export async function dispatchExternalAgentGuide(runtime: AgentRuntimeInternal, active: ActiveTurnSteeringState, input: PendingTurnInput): Promise<void> {
  const port = runtime.externalAgent;
  if (!port?.steerTurn || (input.delivery ?? input.intent?.admittedDelivery) !== "guide") return;
  // Attachments and tool restrictions need a fresh turn; they cannot be dropped by a text-only wire.
  if (input.attachments?.length || input.toolDisallowlist?.length || input.commandKind === "compact" || input.commandKind === "sendGoalCommand") return;
  if (runtime.activeTurn !== active || !active.steerable || port.capabilities?.().turn?.steer !== true) return;
  const first = active.pendingInputs.find(candidate => (candidate.delivery ?? candidate.intent?.admittedDelivery) === "guide");
  if (first !== input) return;
  // Existing drain persists user content and dispatch before external IO, exactly as for model guides.
  const drained = await runtime.drainPendingInput({ activeTurn: active, events: [], traceContext: active.traceContext });
  if (!drained?.pendingInputIds.includes(input.id)) return;
  if (runtime.activeTurn !== active || runtime.externalAgent !== port || !active.steerable || runtime.shuttingDown) throw new Error("The external agent turn changed before steering could be sent. The guide was not retried.");
  if (!await port.steerTurn(input.input)) throw new Error("The external agent no longer accepts steering. The guide was not retried.");
}


/** Settle undispatched guides through the existing queue owner before releasing the turn. */
export async function finishExternalAgentTurn(runtime: AgentRuntimeInternal, input: {
  activeTurn: ActiveTurnSteeringState | undefined;
  events: SessionEvent[];
  traceContext: TraceContext;
  turnId: TurnId;
  aborted: boolean;
  dispose(): void;
}): Promise<void> {
  try {
    if (input.activeTurn && runtime.activeTurn === input.activeTurn) await runtime.fallbackPendingGuidesToQueue?.({ activeTurn: input.activeTurn, events: input.events, traceContext: input.traceContext, reasonCode: input.aborted ? "guide.turnInterrupted" : "guide.noToolBoundary" });
  } finally {
    runtime.releaseTurnStart(input.turnId);
    runtime.finishActiveTurn(input.activeTurn);
    input.dispose();
  }
}
