import type { AgentRuntimeInternal } from "../internal.js";
import type { RegularTurnLoopState } from "./turn-loop-state.js";
import {
  applySubmissionExecutionState,
  sameModelSelection,
  withoutIntentModelSelection,
} from "./turn-model.js";
import { flushModelSwitchHookContext } from "./hooks-model-switch.js";
import { rebuildContextPrefix } from "./context-refresh.js";
import { appendTurnRequestEntries } from "./turn-output-token-continuation.js";
import { applyRuntimeExecutionState } from "../execution-state.js";
import { noteUnattendedFullAccessAttenuation } from "../unattended-full-access.js";
import { activeUnattendedTurnOrigin, withoutUnattendedModeRaise } from "../unattended-mode-latch.js";
import { flushPendingSideShellContext } from "./concurrent-shell.js";

/**
 * In a valid model-step, consume at most one guide to prepare for the next provider request.
 * SendMessage may arrive during a child model request; if a normal text-only step is needed,
 * wait for the future tool batch; the coordinator input always stays in the no-wake queue.
 */
export async function drainInlineGuideForNextRequest(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
): Promise<boolean> {
  // A `!command` the user ran alongside this turn joins here, at a request boundary (row 1852).
  await flushPendingSideShellContext(runtime, state);
  const activeTurn = state.activeTurn;
  if (!activeTurn || !runtime.hasInlineGuidePendingInput(activeTurn)) return false;

  const drained = await runtime.drainPendingInput({
    activeTurn,
    events: state.events,
    traceContext: state.turnTraceContext,
  });
  if (!drained || drained.pendingInputIds.length === 0) return false;
  // A remote message joining as guidance makes the rest of this turn unattended (row #3453).
  if (drained.intent?.turnOrigin === "remote-bridge" && !activeUnattendedTurnOrigin(runtime)) {
    activeTurn.unattendedOrigin = "remote-bridge";
    state.turnOrigin = "remote-bridge";
    await noteUnattendedFullAccessAttenuation(runtime, state.turnTraceContext);
  }
  // YOLO latch (row #3453): a guide cannot raise an unattended turn to Full access.
  drained.intent = withoutUnattendedModeRaise(runtime, drained.intent);

  state.drainedSteerForNextRequest = drained;
  appendTurnRequestEntries(state.turnRequestState, drained.runtimeEntries ?? []);
  // Fixed execution models are only prohibited from being cut, not thrown off by the guide band ...permissions/Plan intent.
  if (state.modelSelectionScope === "execution" && drained.intent) {
    await applyRuntimeExecutionState(runtime, drained.intent, {
      source: "command",
      traceContext: state.turnTraceContext,
    });
  }
  let guideIntent = drained.intent;
  if (state.modelSelectionScope !== "execution" && guideIntent?.modelSelection) {
    const admission = await runtime.admitSessionModelSwitch({
      from: runtime.getSessionModelSelection(),
      to: guideIntent.modelSelection,
      source: "guide",
      traceContext: state.turnTraceContext,
    });
    // A blocked switch still delivers the guide, on the current model (specs/hooks.md).
    if (!admission.allowed) guideIntent = withoutIntentModelSelection(guideIntent);
  }
  const guideModel =
    state.modelSelectionScope === "execution"
      ? undefined
      : await applySubmissionExecutionState(
          runtime,
          guideIntent,
          state.turnTraceContext,
          undefined,
          undefined,
          "guide",
        );
  // PostModelSwitch context joins this turn's next request (specs/hooks.md).
  const switchContext = flushModelSwitchHookContext(runtime);
  if (switchContext) appendTurnRequestEntries(state.turnRequestState, [switchContext]);
  if (guideModel) {
    // Configuration redefinition is not equivalent to modelling; it compares loop execution options, not a session that may have been externally updated.
    const selectionChanged = !sameModelSelection(state.model, guideModel);
    state.model = guideModel;
    // The user's new model is the task's model for routing too (specs/model-routing-and-review-loops.md).
    if (state.routingBaseModel) state.routingBaseModel = guideModel;
    if (selectionChanged) {
      state.turnRequestState.entries = rebuildContextPrefix(runtime, {
        model: guideModel,
        turnRequestEntries: state.turnRequestState.entries,
      });
    }
  }
  state.currentUserMessageId = drained?.latestMessageId ?? state.currentUserMessageId;
  const nextQueryId = drained?.queryIds?.[0];
  if (nextQueryId) {
    // The guide uses the user role and continues in the current active turn; the following request is attributed to the input query.
    state.turnTraceContext = { ...state.turnTraceContext, queryId: nextQueryId };
  }
  if ((drained.toolDisallowlist?.length ?? 0) > 0) {
    // The automation guide does not start another turn; the limits must be combined with the current loop state.
    state.toolDisallowlist = [
      ...new Set([...(state.toolDisallowlist ?? []), ...(drained.toolDisallowlist ?? [])]),
    ];
  }
  state.repeatedToolCallSignature = undefined;
  state.repeatedToolCallStreakCount = 0;
  state.repeatedFailedToolSignature = undefined;
  state.repeatedFailedToolStreakCount = 0;
  state.repeatedToolFailureLimitReached = false;
  return true;
}
