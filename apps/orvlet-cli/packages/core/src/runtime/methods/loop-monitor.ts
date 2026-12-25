// Loop monitor (specs/loop-monitor.md): watches the main agent's streamed text and the token
// log-probabilities and optional entropy the provider returns while it streams. A repeating stream
// with low rolling confidence or low normalized entropy is flagged with a notice, or the step is
// stopped, discarded and asked once more. It never changes permissions, tools, the model or sampling.

import {
  STREAM_RECOVERY_DISCARDED_ERROR_NAME,
  STREAM_RECOVERY_DISCARDED_FINISH,
  TurnMachineImpl,
} from "../deps.js";
import type { MessageId, Model, TraceContext } from "../deps.js";
import {
  LOOP_MONITOR_REMINDER,
  createLoopMonitorWatch,
  describeLoopDetection,
  type LoopMonitorDetection,
  type LoopMonitorMetrics,
} from "@orvlet/shared/loop-monitor";
import { systemReminderAttachmentEntry } from "../../agent/message-history.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { emitReviewLoopResult } from "../task-routing.js";
import { recordModelHistoryRound, type RegularTurnLoopState } from "./turn-loop-state.js";
import { commitTurnRequestEntries } from "./turn-output-token-continuation.js";

/** At most this many stops per turn; later loops of the turn are only flagged. */
export const LOOP_MONITOR_MAX_STOPS_PER_TURN = 1;

export interface StepLoopMonitorWatch {
  /** Aborted when the monitor stops the step; undefined when this step can only be flagged. */
  readonly signal: AbortSignal | undefined;
  onTextDelta(text: string): void;
  onTokenLogprobs(chunk: { logprobs: readonly number[]; entropy?: readonly (number | undefined)[]; text: string }): void;
  metrics(): LoopMonitorMetrics | undefined;
  /** The detection that stopped the step, if it did. */
  stopped(): LoopMonitorDetection | undefined;
  /** Appends the flag notice of a detection that did not stop the step (once). */
  reportFlag(traceContext: TraceContext): Promise<void>;
}

function modelLabel(model: Model): string {
  return String(model.modelId);
}

/** A watch for one model step of the task's main agent, or undefined when the monitor is off. */
export function createStepLoopMonitorWatch(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  querySource: string,
  model: Model,
): StepLoopMonitorWatch | undefined {
  const settings = runtime.config.streamRules?.loopMonitor;
  if (querySource !== "main_turn" || !settings?.enabled) return undefined;
  const canStop = settings.action === "stop" && (state.loopMonitorStops ?? 0) < LOOP_MONITOR_MAX_STOPS_PER_TURN;
  const watch = createLoopMonitorWatch({ threshold: settings.threshold });
  const controller = canStop ? new AbortController() : undefined;
  let stoppedBy: LoopMonitorDetection | undefined;
  let flagged = false;
  const onDetection = (detection: LoopMonitorDetection | undefined) => {
    if (!detection || !controller || stoppedBy) return;
    stoppedBy = detection;
    controller.abort(new Error("The loop monitor stopped a repeating step"));
  };
  return {
    signal: controller?.signal,
    onTextDelta(text) {
      onDetection(watch.pushText(text));
    },
    onTokenLogprobs(chunk) {
      onDetection(watch.pushTokens(chunk));
    },
    metrics: () => watch.metrics(),
    stopped: () => stoppedBy,
    async reportFlag(traceContext) {
      const detection = watch.detected();
      if (!detection || stoppedBy || flagged) return;
      flagged = true;
      await emitReviewLoopResult(
        runtime,
        state,
        {
          kind: "loop",
          outcome: "concern",
          summary: describeLoopDetection(detection, { model: modelLabel(model), action: "flag" }),
          model: { providerId: String(model.providerId), modelId: String(model.modelId) },
        },
        traceContext,
      );
    },
  };
}

/**
 * Discards the stopped step like a stream rule match: the assistant message is closed as discarded
 * (never shown or sent back), the notice is appended, and the reminder joins this turn's requests.
 * The caller repeats the step.
 */
export async function discardStepForLoopMonitor(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  input: {
    assistantCreatedAt: number;
    assistantMessageId: MessageId;
    detection: LoopMonitorDetection;
    model: Model;
    traceContext: TraceContext;
  },
): Promise<void> {
  state.loopMonitorStops = (state.loopMonitorStops ?? 0) + 1;
  await runtime.persistAssistantMessage(
    input.assistantMessageId,
    state.currentUserMessageId,
    input.assistantCreatedAt,
    {
      completed: Date.now(),
      error: {
        name: STREAM_RECOVERY_DISCARDED_ERROR_NAME,
        data: { message: "Partial assistant output was discarded because the loop monitor stopped a repeating step." },
      },
      finish: STREAM_RECOVERY_DISCARDED_FINISH,
    },
    input.traceContext,
    input.model,
  );
  await emitReviewLoopResult(
    runtime,
    state,
    {
      kind: "loop",
      outcome: "concern",
      summary: describeLoopDetection(input.detection, { model: modelLabel(input.model), action: "stop" }),
      model: { providerId: String(input.model.providerId), modelId: String(input.model.modelId) },
      // The projection retracts this step's provisional streamed rows (tool proposals that were
      // never admitted) when it applies the notice; without the id they would survive as errors.
      discardedAssistantMessageId: String(input.assistantMessageId),
    },
    input.traceContext,
  );
  // Numbers only: the streamed text stays out of the logs.
  runtime.logger?.info("Loop monitor stopped a step; repeating it", {
    event: "loop_monitor.stopped",
    module: "core.runtime",
    status: "completed",
    signal: input.detection.signal,
    tokens: input.detection.tokens,
  });
  commitTurnRequestEntries(runtime, state.turnRequestState, [
    systemReminderAttachmentEntry("loop_monitor", LOOP_MONITOR_REMINDER),
  ]);
  // Same bookkeeping as a stream rule match: the step kept nothing and the next request is a new step.
  state.modelResponse = "";
  state.modelStepCount += 1;
  recordModelHistoryRound(state);
  state.turnMachine = new TurnMachineImpl(state.turnMachine.receiveModelResponse(""));
  state.turnMachine = new TurnMachineImpl(state.turnMachine.aggregateResults());
}
