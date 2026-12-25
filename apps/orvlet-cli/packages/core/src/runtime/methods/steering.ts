import {
  SessionEventType,
  createQueryId,
  createSessionEvent,
  traceContextToLogContext,
  type PendingTurnInput,
  type QueryId,
  type TurnSteerInput,
  type TurnSteerResult,
  type TurnSteerSource,
  type TurnId,
} from "../deps.js";
import {
  measureUtf8Bytes,
  MAX_TURN_STEER_INPUT_BYTES,
  previewInput,
} from "../helpers/index.js";
import { dispatchExternalAgentGuide } from "./external-agent-steering.js";
import type { AgentRuntimeInternal } from "../internal.js";

function hasSteerInput(request: Pick<TurnSteerInput, "attachments" | "input">): boolean {
  return request.input.trim().length > 0 || Boolean(request.attachments?.length);
}

export async function steerTurn(
  this: AgentRuntimeInternal,
  input: string | TurnSteerInput,
): Promise<TurnSteerResult> {
  const request = typeof input === "string" ? { input } : input;
  const activeTurn = this.activeTurn;
  const inputSize = measureUtf8Bytes(request.input);
  const inputPreview = previewInput(request.input);

  // Additional entries can lack original text; the old test only looks at input, so accepted attachments cannot enter the authority queue.
  if (!hasSteerInput(request)) {
    return await this.rejectTurnSteer("empty_input", {
      activeTurn,
      expectedTurnId: request.expectedTurnId,
      inputPreview,
      inputSize,
      traceContext: request.traceContext,
    });
  }

  if (inputSize > MAX_TURN_STEER_INPUT_BYTES) {
    return await this.rejectTurnSteer("input_too_large", {
      activeTurn,
      expectedTurnId: request.expectedTurnId,
      inputPreview,
      inputSize,
      traceContext: request.traceContext,
    });
  }

  if (!activeTurn) {
    return await this.rejectTurnSteer("no_active_turn", {
      expectedTurnId: request.expectedTurnId,
      inputPreview,
      inputSize,
      traceContext: request.traceContext,
    });
  }

  if (request.expectedTurnId !== undefined && request.expectedTurnId !== activeTurn.turnId) {
    return await this.rejectTurnSteer("expected_turn_mismatch", {
      activeTurn,
      expectedTurnId: request.expectedTurnId,
      inputPreview,
      inputSize,
      traceContext: request.traceContext,
    });
  }

  if (!activeTurn.steerable) {
    return await this.rejectTurnSteer("turn_not_steerable", {
      activeTurn,
      expectedTurnId: request.expectedTurnId,
      inputPreview,
      inputSize,
      traceContext: request.traceContext,
    });
  }

  // A guide is a prompt too: UserPromptSubmit hooks see it with its typed origin and may block it
  // (specs/hooks.md). Coordinator, subagent and notification guides are not prompts and skip them.
  const promptOrigin = request.inputPresentation === "external_content_steer"
    ? "external_content" as const
    : request.inputPresentation === "user_steer" ? "user" as const : undefined;
  if (promptOrigin) {
    const hookResult = await this.runUserPromptSubmitHooks(
      request.input, request.attachments as never, activeTurn.traceContext, undefined, promptOrigin);
    if (hookResult.preventContinuation) {
      return await this.rejectTurnSteer("blocked_by_hook", {
        activeTurn,
        expectedTurnId: request.expectedTurnId,
        inputPreview,
        inputSize,
        traceContext: request.traceContext,
      });
    }
    // The turn may have ended while the hook ran; never queue into a finished turn.
    if (this.activeTurn !== activeTurn || !activeTurn.steerable) {
      return await this.rejectTurnSteer(this.activeTurn ? "turn_not_steerable" : "no_active_turn", {
        activeTurn: this.activeTurn,
        expectedTurnId: request.expectedTurnId,
        inputPreview,
        inputSize,
        traceContext: request.traceContext,
      });
    }
  }

  const queryId = request.queryId ?? (request.inputId as QueryId | undefined) ?? createQueryId();
  const commandKind = request.commandKind;
  const source: TurnSteerSource | undefined = request.source;
  const delivery = request.delivery;
  const toolDisallowlist = request.toolDisallowlist;
  const queuePosition = activeTurn.pendingInputs.length;
  const intent = request.intent
    ? {
        ...request.intent,
        admittedDelivery: request.delivery ?? request.intent.admittedDelivery,
        queuePosition,
      }
    : undefined;
  const pendingInput: PendingTurnInput = {
    id:
      request.pendingInputId ??
      request.intent?.queueItemId ??
      this.createPendingInputId(activeTurn.turnId),
    input: request.input,
    queuedAt: new Date(),
    traceId: activeTurn.traceContext.traceId,
    queryId,
    ...(commandKind ? { commandKind } : {}),
    ...(source ? { source } : {}),
    ...(request.inputPresentation ? { inputPresentation: request.inputPresentation } : {}),
    ...(delivery ? { delivery } : {}),
    ...(intent ? { intent } : {}),
    ...(request.attachments ? { attachments: request.attachments } : {}),
    ...(toolDisallowlist ? { toolDisallowlist } : {}),
    turnId: activeTurn.turnId,
  };
  activeTurn.pendingInputs.push(pendingInput);
  const queueLength = activeTurn.pendingInputs.length;
  const event = createSessionEvent(
    SessionEventType.TurnSteerQueued,
    this.sessionId,
    {
      inputId: request.inputId,
      queryId,
      pendingInputId: pendingInput.id,
      input: pendingInput.input,
      inputPreview,
      inputSize,
      ...(commandKind ? { commandKind } : {}),
      ...(source ? { source } : {}),
      ...(request.inputPresentation ? { inputPresentation: request.inputPresentation } : {}),
      ...(delivery ? { delivery } : {}),
      ...(intent ? { intent } : {}),
      ...(toolDisallowlist ? { toolDisallowlist } : {}),
      targetTurnId: activeTurn.turnId,
      queueLength,
    },
    {
      traceId: activeTurn.traceContext.traceId,
      turnId: activeTurn.turnId,
    },
  );
  await this.appendEvent(event, activeTurn.traceContext);
  this.logger?.debug("Turn steer queued", {
    ...traceContextToLogContext(activeTurn.traceContext),
    activeTurnKind: activeTurn.kind,
    activeTurnSteerable: activeTurn.steerable,
    inputId: request.inputId,
    queryId,
    event: "turn.steer.queued",
    expectedTurnId: request.expectedTurnId,
    inputPreview,
    inputSize,
    module: "core.runtime",
    pendingInputId: pendingInput.id,
    queueLength,
    ...(source ? { source } : {}),
    ...(request.inputPresentation ? { inputPresentation: request.inputPresentation } : {}),
    status: "waiting",
    targetTurnId: activeTurn.turnId,
  });

  await dispatchExternalAgentGuide(this, activeTurn, pendingInput);

  return {
    kind: "queued",
    pendingInputId: pendingInput.id,
    queueLength,
    turnId: activeTurn.turnId,
  };
}

export async function enqueueDeferredInput(
  this: AgentRuntimeInternal,
  input: string | TurnSteerInput,
): Promise<TurnSteerResult> {
  const request = typeof input === "string" ? { input } : input;
  const inputSize = measureUtf8Bytes(request.input);
  const inputPreview = previewInput(request.input);
  const traceContext = request.traceContext ?? this.rootTraceContext;

  if (!hasSteerInput(request)) {
    return await this.rejectTurnSteer("empty_input", {
      inputPreview,
      inputSize,
      traceContext,
    });
  }

  if (inputSize > MAX_TURN_STEER_INPUT_BYTES) {
    return await this.rejectTurnSteer("input_too_large", {
      inputPreview,
      inputSize,
      traceContext,
    });
  }

  const targetTurnId =
    this.activeTurn?.turnId ??
    this.latestAssistantTurnId ??
    traceContext.turnId ??
    ("deferred" as TurnId);
  const queryId = request.queryId ?? (request.inputId as QueryId | undefined) ?? createQueryId();
  const commandKind = request.commandKind;
  const source: TurnSteerSource | undefined = request.source;
  const delivery = request.delivery ?? "queue";
  const toolDisallowlist = request.toolDisallowlist;
  const pendingInputId =
    request.pendingInputId ??
    request.intent?.queueItemId ??
    this.createPendingInputId(targetTurnId);
  const projection = await this.rebuildProjection();
  const queueLength = projection.pendingSteerInputs.length + 1;
  const intent = request.intent
    ? {
        ...request.intent,
        admittedDelivery: delivery,
        queuePosition: queueLength - 1,
      }
    : undefined;
  const event = createSessionEvent(
    SessionEventType.TurnSteerQueued,
    this.sessionId,
    {
      ...(request.inputId ? { inputId: request.inputId } : {}),
      queryId,
      pendingInputId,
      input: request.input,
      inputPreview,
      inputSize,
      ...(commandKind ? { commandKind } : {}),
      ...(source ? { source } : {}),
      ...(request.inputPresentation ? { inputPresentation: request.inputPresentation } : {}),
      delivery,
      ...(intent ? { intent } : {}),
      ...(toolDisallowlist ? { toolDisallowlist } : {}),
      ...(request.holdReason ? { holdReason: request.holdReason } : {}),
      targetTurnId,
      queueLength,
    },
    {
      traceId: traceContext.traceId,
      turnId: targetTurnId,
    },
  );
  await this.appendEvent(event, traceContext);
  this.logger?.debug("Deferred input queued", {
    ...traceContextToLogContext(traceContext),
    delivery,
    event: "turn.deferred_input.queued",
    inputId: request.inputId,
    inputPreview,
    inputSize,
    module: "core.runtime",
    pendingInputId,
    queueLength,
    status: "waiting",
    targetTurnId,
  });

  return {
    kind: "queued",
    pendingInputId,
    queueLength,
    turnId: targetTurnId,
  };
}

export { beginActiveTurn } from "./steering-active-turn.js";
export { reserveTurnStart } from "./steering-active-turn.js";
export { releaseTurnStart } from "./steering-active-turn.js";
export { finishActiveTurn } from "./steering-active-turn.js";
export { createPendingInputId } from "./steering-active-turn.js";
export { rejectTurnSteer } from "./steering-active-turn.js";
export { hasPendingInput } from "./steering-guide-drain.js";
export { hasInlineGuidePendingInput } from "./steering-guide-drain.js";
export { fallbackPendingGuidesToQueue } from "./steering-guide-drain.js";
export { reservePendingInputById } from "./steering-input-reservations.js";
export { markPendingInputPromoting } from "./steering-input-reservations.js";
export { releasePendingInputReservation } from "./steering-input-reservations.js";
export { removePendingInputById } from "./steering-input-reservations.js";
export { discardHeldPendingInputById } from "./steering-input-reservations.js";
export { clearAllPendingInputs } from "./steering-input-reservations.js";
export { editPendingInputById } from "./steering-input-editing.js";
export { reorderPendingInput } from "./steering-input-editing.js";
export { setQueueAutoDrain } from "./steering-input-editing.js";
export { completeExternalQueueDrain } from "./steering-input-editing.js";
export { setFollowupMode } from "./steering-input-editing.js";
export { emitModelSelected } from "./steering-input-editing.js";
export { emitModeChanged } from "./steering-input-editing.js";
export { drainPendingInput } from "./steering-guide-drain.js";
export { discardPendingInput } from "./steering-input-discard.js";
export { discardPersistedPendingSteerInputs } from "./steering-input-discard.js";
