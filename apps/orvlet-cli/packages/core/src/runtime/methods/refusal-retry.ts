// Refusal retry (specs/model-routing-and-review-loops.md, "Refusal retry"): a step the provider
// ended as a refusal is discarded like a stream-rule match and repeated once on the retry model the
// user chose for the task. Without one, the turn ends as usual and a refusal notice offers
// "Retry with another model".

import {
  SessionEventType,
  STREAM_RECOVERY_DISCARDED_ERROR_NAME,
  STREAM_RECOVERY_DISCARDED_FINISH,
  TurnMachineImpl,
} from "../deps.js";
import type { MessageId, Model, TraceContext } from "../deps.js";
import type { ModelRefusedPayload } from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../internal.js";
import { switchLoopModel } from "../task-routing.js";
import { recordModelHistoryRound, type RegularTurnLoopState } from "./turn-loop-state.js";

/** Closes the refused step as discarded and switches the rest of the turn to the retry model. */
export async function discardRefusedStepForRetry(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  input: {
    assistantCreatedAt: number;
    assistantMessageId: MessageId;
    model: Model;
    retryModel: Model;
    traceContext: TraceContext;
  },
): Promise<void> {
  await runtime.persistAssistantMessage(
    input.assistantMessageId,
    state.currentUserMessageId,
    input.assistantCreatedAt,
    {
      completed: Date.now(),
      error: {
        name: STREAM_RECOVERY_DISCARDED_ERROR_NAME,
        data: { message: "The model declined this request; the step was repeated on another model." },
      },
      finish: STREAM_RECOVERY_DISCARDED_FINISH,
    },
    input.traceContext,
    input.model,
  );
  runtime.logger?.info("Model refused; repeating the step on the refusal retry model", {
    event: "task_routing.refusal_retry",
    module: "core.runtime",
    fromProviderId: String(input.model.providerId),
    fromModelId: String(input.model.modelId),
    toProviderId: String(input.retryModel.providerId),
    toModelId: String(input.retryModel.modelId),
  });
  state.refusalRetryModel = input.retryModel;
  await switchLoopModel(runtime, state, input.retryModel, "refusal");
  // Same bookkeeping as a stream-rule discard: the step kept nothing and the next request is a new step.
  state.modelResponse = "";
  state.modelStepCount += 1;
  state.lastRoutedStepIndex = state.modelStepCount;
  recordModelHistoryRound(state);
  state.turnMachine = new TurnMachineImpl(state.turnMachine.receiveModelResponse(""));
  state.turnMachine = new TurnMachineImpl(state.turnMachine.aggregateResults());
}

/** The refusal notice with "Retry with another model" (memory only). */
export async function emitModelRefused(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  model: Model,
  traceContext: TraceContext,
): Promise<void> {
  const payload: ModelRefusedPayload = {
    model: { providerId: String(model.providerId), modelId: String(model.modelId) },
  };
  const event = runtime.createEvent(SessionEventType.ModelRefused, payload, traceContext);
  await runtime.appendEvent(event, traceContext);
  state.events.push(event);
}
