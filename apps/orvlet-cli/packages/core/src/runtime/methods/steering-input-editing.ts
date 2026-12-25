import type { QueuePauseReason } from "@orvlet/contracts";
import {
  SessionEventType,
  createSessionEvent,
  type CollaborationMode,
  type ModelSelection,
  type ModelSelectionOrigin,
  type TraceContext,
} from "../deps.js";
import { cloneModelSelection } from "../model-selection.js";
import { createRuntimeModel } from "./runtime-model.js";
import { measureUtf8Bytes, previewInput } from "../helpers/index.js";
import { effectiveContextWindow } from "./context-limit.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { persistSessionInputUpdates } from "./steering-input-persistence.js";
import { persistQueueHold, persistQueueOrder } from "./queue-recovery-state.js";

export async function editPendingInputById(
  this: AgentRuntimeInternal,
  options: {
    pendingInputId: string;
    newText: string;
    traceContext: TraceContext;
  },
): Promise<boolean> {
  const activeTurn = this.activeTurn;
  const pendingInput = activeTurn?.pendingInputs.find((item) => item.id === options.pendingInputId);
  if (!activeTurn || !pendingInput) {
    // held to fall back: held It is only in the event log/Projects, after the projection position
    // Repeated with id TurnSteerQueued (v4 reducer Updated and stored).
    const projection = await this.rebuildProjection();
    const held = projection.pendingSteerInputs.find(
      (item) => item.pendingInputId === options.pendingInputId,
    );
    if (!held) return false;
    await persistSessionInputUpdates(this, [{ id: held.pendingInputId, text: options.newText }]);
    const event = createSessionEvent(
      SessionEventType.TurnSteerQueued,
      this.sessionId,
      {
        pendingInputId: held.pendingInputId,
        input: options.newText,
        inputPreview: previewInput(options.newText),
        inputSize: measureUtf8Bytes(options.newText),
        ...(held.commandKind ? { commandKind: held.commandKind } : {}),
        ...(held.intent ? { intent: held.intent } : {}),
        ...(held.toolDisallowlist ? { toolDisallowlist: held.toolDisallowlist } : {}),
        queueLength: projection.pendingSteerInputs.length,
        targetTurnId: held.targetTurnId,
      },
      {
        traceId: options.traceContext.traceId,
        turnId: held.targetTurnId,
      },
    );
    await this.appendEvent(event, options.traceContext);
    return true;
  }
  await persistSessionInputUpdates(this, [{ id: pendingInput.id, text: options.newText }]);
  pendingInput.input = options.newText;
  const event = createSessionEvent(
    SessionEventType.TurnSteerQueued,
    this.sessionId,
    {
      pendingInputId: pendingInput.id,
      queryId: pendingInput.queryId,
      input: options.newText,
      inputPreview: previewInput(options.newText),
      inputSize: measureUtf8Bytes(options.newText),
      ...(pendingInput.commandKind ? { commandKind: pendingInput.commandKind } : {}),
      ...(pendingInput.delivery ? { delivery: pendingInput.delivery } : {}),
      ...(pendingInput.inputPresentation
        ? { inputPresentation: pendingInput.inputPresentation }
        : {}),
      ...(pendingInput.intent ? { intent: pendingInput.intent } : {}),
      ...(pendingInput.toolDisallowlist ? { toolDisallowlist: pendingInput.toolDisallowlist } : {}),
      queueLength: activeTurn.pendingInputs.length,
      targetTurnId: activeTurn.turnId,
    },
    {
      traceId: activeTurn.traceContext.traceId,
      turnId: activeTurn.turnId,
    },
  );
  await this.appendEvent(event, options.traceContext);
  return true;
}

/**
 * (v4 queue The repair: take pendingInputId to move beforePendingInputId before ( null = to the end of the group,
 * The hair TurnSteerReordered(The new order). v4 reducer Replaced in new order queue rows. Untold → false.
 */
export async function reorderPendingInput(
  this: AgentRuntimeInternal,
  options: {
    pendingInputId: string;
    beforePendingInputId: string | null;
    traceContext: TraceContext;
  },
): Promise<boolean> {
  const activeTurn = this.activeTurn;
  const fromIndexActive =
    activeTurn?.pendingInputs.findIndex((item) => item.id === options.pendingInputId) ?? -1;
  if (!activeTurn || fromIndexActive < 0) {
    // held Returns: Returns in the projection sequence TurnSteerReordered (v4 reducer re-order according to the new order).
    const projection = await this.rebuildProjection();
    const heldIds = projection.pendingSteerInputs.map((item) => item.pendingInputId);
    const fromIndex = heldIds.indexOf(options.pendingInputId);
    if (fromIndex < 0) return false;
    heldIds.splice(fromIndex, 1);
    if (options.beforePendingInputId === null) {
      heldIds.push(options.pendingInputId);
    } else {
      const beforeIndex = heldIds.indexOf(options.beforePendingInputId);
      if (beforeIndex < 0) {
        heldIds.push(options.pendingInputId);
      } else {
        heldIds.splice(beforeIndex, 0, options.pendingInputId);
      }
    }
    await persistSessionInputUpdates(
      this,
      heldIds.map((id, queuePosition) => ({ id, queuePosition })),
    );
    await persistQueueOrder(this, heldIds);
    const targetTurnId =
      projection.pendingSteerInputs.find((item) => item.pendingInputId === options.pendingInputId)
        ?.targetTurnId ?? projection.pendingSteerInputs[0]!.targetTurnId;
    const event = createSessionEvent(
      SessionEventType.TurnSteerReordered,
      this.sessionId,
      {
        orderedPendingInputIds: heldIds,
        targetTurnId,
      },
      {
        traceId: options.traceContext.traceId,
        turnId: targetTurnId,
      },
    );
    await this.appendEvent(event, options.traceContext);
    return true;
  }
  const items = [...activeTurn.pendingInputs];
  const fromIndex = items.findIndex((item) => item.id === options.pendingInputId);
  if (fromIndex < 0) return false;
  const [moved] = items.splice(fromIndex, 1);
  if (!moved) return false;
  if (options.beforePendingInputId === null) {
    items.push(moved);
  } else {
    const beforeIndex = items.findIndex((item) => item.id === options.beforePendingInputId);
    if (beforeIndex < 0) {
      // The target is gone → Return to the team, not losing.
      items.push(moved);
    } else {
      items.splice(beforeIndex, 0, moved);
    }
  }
  // Repeat the number without update intent.queuePosition, will give live queue The order is correct,
  // but drain after transcript Write again admission The old location of the time, causing cold heat projections facts crossed.
  const reorderedItems = items.map((item, index) =>
    item.intent ? { ...item, intent: { ...item.intent, queuePosition: index } } : item,
  );
  await persistSessionInputUpdates(
    this,
    reorderedItems.map((item, queuePosition) => ({ id: item.id, queuePosition })),
  );
  await persistQueueOrder(
    this,
    reorderedItems.map((item) => item.id),
  );
  activeTurn.pendingInputs.splice(0, activeTurn.pendingInputs.length, ...reorderedItems);
  const event = createSessionEvent(
    SessionEventType.TurnSteerReordered,
    this.sessionId,
    {
      orderedPendingInputIds: reorderedItems.map((item) => item.id),
      targetTurnId: activeTurn.turnId,
    },
    {
      traceId: activeTurn.traceContext.traceId,
      turnId: activeTurn.turnId,
    },
  );
  await this.appendEvent(event, options.traceContext);
  return true;
}

/**
 * (v4 setAutoDrain): turned to queue autoDrain Delegation (session level configuration, with active turn It has nothing to do.)
 * Only adding QueueAutoDrainChanged The incident is confessed v4 Projects of consumption; held The origin ( completed+queue>0+autoDrain=false
 * → choice Routing and follow-up heldQueueDisposition Command closed to send the word.
 */
export async function setQueueAutoDrain(
  this: AgentRuntimeInternal,
  options: {
    autoDrain: boolean;
    pauseReason?: QueuePauseReason;
    traceContext: TraceContext;
  },
): Promise<void> {
  // false -> true The user is recovered from the suspension bar. The old suspension item exists only in the event projection, not the new
  // activeTurn.pendingInputs Changes during the restoration period CLI External layer in full projection FIFO increased by one.
  if (options.autoDrain && !this.queueAutoDrain) {
    this.queueExternalDrainActive = true;
  } else if (!options.autoDrain) {
    this.queueExternalDrainActive = false;
  }
  // Entry at the same time runtime (drain The door) and the event log (projects are suspended).
  this.queueAutoDrain = options.autoDrain;
  // The hold also outlives this process (specs/session-auto-reconnect.md, "Durable hold").
  await persistQueueHold(
    this,
    options.autoDrain ? { held: false } : { held: true, reason: options.pauseReason ?? "manual" },
  );
  const event = createSessionEvent(
    SessionEventType.QueueAutoDrainChanged,
    this.sessionId,
    {
      autoDrain: options.autoDrain,
      ...(!options.autoDrain && options.pauseReason ? { pauseReason: options.pauseReason } : {}),
    },
    { traceId: options.traceContext.traceId },
  );
  await this.appendEvent(event, options.traceContext);
}

/** CLI Projects confirm that the recovery line has been empty, re-admissible core in the following tool batch Border consumption guide. */
export function completeExternalQueueDrain(this: AgentRuntimeInternal): void {
  this.queueExternalDrainActive = false;
}

/**
 * (v4 setFollowupMode): turned to followup Routing mode (session level configuration)
 * Only adding FollowupModeChanged The incident is confessed v4 Projects of consumption; running when computeInputRouting according to this
 * enqueue (queue)and guide The choice between.
 */
export async function setFollowupMode(
  this: AgentRuntimeInternal,
  options: {
    mode: "queue" | "guide";
    traceContext: TraceContext;
  },
): Promise<void> {
  const event = createSessionEvent(
    SessionEventType.FollowupModeChanged,
    this.sessionId,
    { mode: options.mode },
    { traceId: options.traceContext.traceId },
  );
  await this.appendEvent(event, options.traceContext);
}

/**
 * (v4 switchModelConfig): Added after Models Change ModelSelected Events are for projection consumption.
 * v4 reducer of onModelSelected Updated by this config.provider/model/thought and the actual context window,
 * and (in the middle of the shift) modelChange marker. actual provider client Change by app.setModel and completed,
 * Here, the complete model capacity group after the switch is written into the same event.
 */
export async function emitModelSelected(
  this: AgentRuntimeInternal,
  options: {
    modelSelection: ModelSelection;
    model?: import("../deps.js").Model;
    effectiveReasoningLevel?: string;
    previousModelSelection?: ModelSelection | null;
    contextLimit?: number | null;
    origin?: ModelSelectionOrigin;
    supportedThoughtLevels?: readonly string[];
    traceContext: TraceContext;
  },
): Promise<void> {
  const model = options.model ?? createRuntimeModel(this, { selection: options.modelSelection });
  const event = createSessionEvent(
    SessionEventType.ModelSelected,
    this.sessionId,
    {
      // Models change events must be created from this time Active Model Read the window, no more copy Runtime Config.
      // The window the next step can use: the model's own, or the user's smaller context limit (row 2624).
      contextWindow: effectiveContextWindow(model.properties.contextWindow, options.contextLimit === undefined ? (this.taskContextLimit ?? null) : options.contextLimit),
      modelSelection: cloneModelSelection(options.modelSelection),
      ...(options.contextLimit !== undefined ? { contextLimit: options.contextLimit } : {}),
      ...(options.effectiveReasoningLevel
        ? { effectiveReasoningLevel: options.effectiveReasoningLevel }
        : {}),
      // previousModelSelection=null It is obvious ∅→X The model limits cannot be truthy judgment of loss.
      ...(options.previousModelSelection !== undefined
        ? {
            previousModelSelection: options.previousModelSelection
              ? cloneModelSelection(options.previousModelSelection)
              : null,
          }
        : {}),
      ...(options.origin ? { origin: options.origin } : {}),
      ...(options.supportedThoughtLevels
        ? { supportedThoughtLevels: [...options.supportedThoughtLevels] }
        : {}),
    },
    { traceId: options.traceContext.traceId },
  );
  await this.appendEvent(event, options.traceContext);
}

/**
 * (v4 switchCollaborationMode): Change the collaboration mode after adding SessionModeChanged The incident.
 * app.setMode Only updated runtime config + Property and Property Preferences ( session-mode-port of
 * enterPlanMode/exitPlanMode Only covered plan The road road, v4 projected config.mode Updated by this supplement.
 */
export async function emitModeChanged(
  this: AgentRuntimeInternal,
  options: {
    mode: CollaborationMode;
    previousMode: CollaborationMode;
    traceContext: TraceContext;
  },
): Promise<void> {
  const event = createSessionEvent(
    SessionEventType.SessionModeChanged,
    this.sessionId,
    {
      mode: this.getMode(),
      planEnabled: this.getPlanEnabled(),
      previousMode: options.previousMode,
      source: "command",
    },
    { traceId: options.traceContext.traceId },
  );
  await this.appendEvent(event, options.traceContext);
}
