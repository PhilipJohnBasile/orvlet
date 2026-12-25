// Confidence parts of task routing (specs/confidence-aware-handoff.md, specs/confidence-step-pruning.md):
// after an agent step of the task's own main session, the step's token-probability confidence
// (from provider metadata, only when the provider returned log-probabilities) is calibrated against
// the model's advisor verdicts and may prune the step (sample again) or hand the rest of the turn to
// the model the user chose. Every decision that changed something is kept as a receipt in the task's
// routing state. Advisor verdicts on scored answers add calibration evidence.

import {
  STREAM_RECOVERY_DISCARDED_ERROR_NAME,
  STREAM_RECOVERY_DISCARDED_FINISH,
  TurnMachineImpl,
} from "./deps.js";
import type { MessageId, Model, TraceContext } from "./deps.js";
import { estimateConfidence, readTokenConfidenceMetadata } from "@orvlet/shared/confidence-calibration";
import { readCalibration, recordCalibrationEntry } from "@orvlet/shared/confidence-calibration-node";
import { defaultOrvletDataRoot } from "@orvlet/shared/team-board-node";
import {
  appendConfidenceReceipt,
  decideConfidenceStep,
  describeConfidenceReceipt,
  wantsTokenConfidence,
  type ConfidenceReceipt,
  type TaskRoutingModelRef,
} from "@orvlet/shared/task-routing";
import type { AgentRuntimeInternal } from "./internal.js";
import { recordModelHistoryRound, type RegularTurnLoopState } from "./methods/turn-loop-state.js";
import {
  buildRoutedModel,
  emitReviewLoopResult,
  emitTaskRoutingChanged,
  getTaskRouting,
  persistTaskRoutingEntry,
  switchLoopModel,
} from "./task-routing.js";

function ref(model: { providerId: unknown; modelId: unknown }): TaskRoutingModelRef {
  return { providerId: String(model.providerId), modelId: String(model.modelId) };
}

function sameModel(left: { providerId: unknown; modelId: unknown }, right: { providerId: unknown; modelId: unknown }): boolean {
  return String(left.providerId) === String(right.providerId) && String(left.modelId) === String(right.modelId);
}

async function recordReceipt(runtime: AgentRuntimeInternal, state: RegularTurnLoopState, receipt: ConfidenceReceipt): Promise<void> {
  const routing = runtime.config.taskRouting;
  if (routing) {
    const next = { ...routing, confidenceReceipts: appendConfidenceReceipt(routing.confidenceReceipts, receipt) };
    runtime.config.taskRouting = next;
    try {
      await persistTaskRoutingEntry(runtime.sessionStore, runtime.sessionId, next);
    } catch (error) {
      runtime.logger?.warn("A confidence receipt could not be saved", {
        event: "task_routing.confidence_receipt_failed",
        module: "core.runtime",
        error: error instanceof Error ? error.message : String(error),
      });
    }
    await emitTaskRoutingChanged(runtime, state.turnTraceContext);
  }
  await emitReviewLoopResult(
    runtime,
    state,
    {
      kind: "confidence",
      outcome: receipt.action === "noSignal" ? "skipped" : "concern",
      summary: describeConfidenceReceipt(receipt),
      model: receipt.model,
    },
    state.turnTraceContext,
  );
  runtime.logger?.info("Confidence decision", {
    event: "task_routing.confidence",
    module: "core.runtime",
    action: receipt.action,
    calibrated: receipt.calibrated,
    evidence: receipt.evidence,
  });
}

export type ConfidenceStepOutcome = { action: "keep" } | { action: "prune" } | { action: "handoff"; model: Model };

/**
 * Judges a finished agent step. Returns what to do; the caller discards the step (after recording
 * its usage) for prune and handoff via {@link discardStepForConfidence}.
 */
export async function judgeStepConfidence(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  input: { providerMetadata: unknown; model: Model; querySource: string; hasToolCalls: boolean },
): Promise<ConfidenceStepOutcome> {
  const routing = getTaskRouting(runtime);
  state.lastStepConfidence = undefined;
  if (input.querySource !== "main_turn" || !wantsTokenConfidence(routing) || state.modelSelectionScope === "execution") {
    return { action: "keep" };
  }
  const signal = readTokenConfidenceMetadata(input.providerMetadata);
  const threshold = routing?.confidenceHandoff?.threshold ?? routing?.confidencePruning?.threshold ?? 0.5;
  if (!signal) {
    // A tool-call-only step has no scored text; only a text step without a signal is reported.
    if (!input.hasToolCalls && !state.confidenceNoSignalNoted && !state.confidenceHandoffModel) {
      state.confidenceNoSignalNoted = true;
      await recordReceipt(runtime, state, {
        at: Date.now(),
        action: "noSignal",
        model: ref(input.model),
        threshold,
        calibrated: false,
        evidence: 0,
      });
    }
    return { action: "keep" };
  }
  const modelRef = ref(input.model);
  const entries = await readCalibration(defaultOrvletDataRoot(), modelRef).catch(() => []);
  const estimate = estimateConfidence(signal.confidence, entries);
  state.lastStepConfidence = { model: modelRef, confidence: signal.confidence };
  const handoffRef = routing?.confidenceHandoff?.model;
  const decision = decideConfidenceStep({
    routing,
    estimate: estimate.estimate,
    tokens: signal.tokens,
    prunedThisTurn: state.confidencePrunes ?? 0,
    handedOffThisTurn: state.confidenceHandoffModel !== undefined,
    stepOnHandoffModel: handoffRef ? sameModel(handoffRef, input.model) : false,
  });
  if (decision.action === "keep") return { action: "keep" };
  const base = {
    at: Date.now(),
    model: modelRef,
    confidence: signal.confidence,
    estimate: estimate.estimate,
    threshold: decision.threshold,
    calibrated: estimate.calibrated,
    evidence: estimate.evidence,
    tokens: signal.tokens,
  };
  if (decision.action === "prune") {
    state.confidencePrunes = (state.confidencePrunes ?? 0) + 1;
    await recordReceipt(runtime, state, { ...base, action: "prune" });
    return { action: "prune" };
  }
  const target = handoffRef ? await buildRoutedModel(runtime, state, handoffRef, "Hand off when unsure") : undefined;
  if (!target || sameModel(target, input.model)) return { action: "keep" };
  await recordReceipt(runtime, state, { ...base, action: "handoff", toModel: ref(target) });
  return { action: "handoff", model: target };
}

/** Closes the judged step as discarded and prepares the next request (same model, or the handoff model). */
export async function discardStepForConfidence(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  input: {
    assistantCreatedAt: number;
    assistantMessageId: MessageId;
    model: Model;
    outcome: Exclude<ConfidenceStepOutcome, { action: "keep" }>;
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
        data: {
          message:
            input.outcome.action === "prune"
              ? "Pruned: the model was unsure; sampled again."
              : "Handed off: the model was unsure; the step was repeated on another model.",
        },
      },
      finish: STREAM_RECOVERY_DISCARDED_FINISH,
    },
    input.traceContext,
    input.model,
  );
  if (input.outcome.action === "handoff") {
    state.confidenceHandoffModel = input.outcome.model;
    await switchLoopModel(runtime, state, input.outcome.model, "confidence");
  }
  // Same bookkeeping as a refused step: the step kept nothing and the next request is a new step.
  state.modelResponse = "";
  state.modelStepCount += 1;
  state.lastRoutedStepIndex = state.modelStepCount;
  recordModelHistoryRound(state);
  state.turnMachine = new TurnMachineImpl(state.turnMachine.receiveModelResponse(""));
  state.turnMachine = new TurnMachineImpl(state.turnMachine.aggregateResults());
}

/** An advisor verdict on a turn whose final step was scored adds calibration evidence. */
export async function recordAdvisorCalibration(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  verdict: "ok" | "concern" | "block",
): Promise<void> {
  const scored = state.lastStepConfidence;
  if (!scored) return;
  try {
    await recordCalibrationEntry(defaultOrvletDataRoot(), scored.model, {
      at: Date.now(),
      confidence: scored.confidence,
      ok: verdict === "ok",
    });
  } catch (error) {
    runtime.logger?.warn("Calibration evidence could not be saved", {
      event: "task_routing.calibration_failed",
      module: "core.runtime",
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

