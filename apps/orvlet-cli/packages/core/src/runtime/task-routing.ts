// Runtime side of per-task model routing (specs/model-routing-and-review-loops.md). The session
// runtime owns the setting (config.taskRouting, persisted as a session entry), admits lead turns and
// decides the model of every step with the pure selectTaskRoute; the Host only forwards the command.

import {
  SessionEventType,
  type Model,
  type ModelRoutedPayload,
  type ModelSelection,
  type ReviewLoopResultPayload,
  type SessionId,
  type SessionStorePort,
  type TaskRoutingChangedPayload,
  type TraceContext,
} from "@orvlet/contracts";
import {
  adaptiveCandidatesFor,
  adaptiveRoutingSettingProblem,
  isLeadTurnAvailable,
  nextLeadTurnsUsed,
  normalizeTaskRouting,
  selectTaskRoute,
  taskRoutingModels,
  taskRoutingStateSchema,
  type TaskRouting,
  type TaskRoutingModelRef,
  type TaskRoutingState,
} from "@orvlet/shared/task-routing";
import { decideAdaptiveStep, restoreAdaptiveRouting } from "./adaptive-routing.js";
import { resolveAdvisorRunSelection } from "./advisor.js";
import type { AgentRuntimeInternal } from "./internal.js";
import { rebuildContextPrefix } from "./methods/context-refresh.js";
import type { RegularTurnLoopState } from "./methods/turn-loop-state.js";
import { createTurnModel } from "./methods/turn-model.js";
import type { SetTaskRoutingResult } from "./runtime-method-types.js";
export type { SetTaskRoutingResult } from "./runtime-method-types.js";

export const SESSION_ENTRY_TASK_ROUTING = "runtime/task_routing";
const TASK_ROUTING_ENTRY_ID_SUFFIX = "runtime:task_routing";

/** Routing applies only to a task's own main session, never to subagents or workflow actors. */
export function isRoutableTask(runtime: Pick<AgentRuntimeInternal, "config">): boolean {
  const taskType = runtime.config.taskType;
  return taskType !== "subagent_child" && taskType !== "workflow_child" && taskType !== "nested_workflow_child";
}

export function getTaskRouting(
  runtime: Pick<AgentRuntimeInternal, "config">,
): TaskRoutingState | undefined {
  return isRoutableTask(runtime) ? (runtime.config.taskRouting ?? undefined) : undefined;
}

function toSelection(model: TaskRoutingModelRef): ModelSelection {
  return { providerId: model.providerId, modelId: model.modelId } as ModelSelection;
}

/** Validates, persists (session entry, upsert) and applies the task's routing setting. */
export async function setTaskRoutingSetting(
  runtime: AgentRuntimeInternal,
  routing: TaskRouting | null,
): Promise<SetTaskRoutingResult> {
  const normalized = normalizeTaskRouting(routing);
  for (const { model } of taskRoutingModels(normalized)) {
    if (!resolveAdvisorRunSelection(runtime, toSelection(model))) return { status: "unavailable", model };
  }
  if (normalized?.advisorReview && !runtime.config.advisorModel) return { status: "noAdvisor" };
  if (normalized?.adaptive) {
    // The task's own model is always a candidate; at least one other admitted model is needed.
    const problem = adaptiveRoutingSettingProblem(
      normalized.adaptive,
      adaptiveCandidatesFor({ providerId: "\u0000task", modelId: "\u0000task" }, normalized).length,
    );
    if (problem === "noCandidates") return { status: "adaptiveNoCandidates" };
    if (problem === "promotionRequired") return { status: "promotionRequired" };
  }
  const previous = runtime.config.taskRouting ?? null;
  const state: TaskRoutingState | null = normalized
    ? {
        ...normalized,
        leadTurnsUsed: nextLeadTurnsUsed(previous, normalized, previous?.leadTurnsUsed ?? 0),
        // Receipts are history, not setting: a save keeps them (specs/confidence-aware-handoff.md).
        ...(previous?.confidenceReceipts?.length ? { confidenceReceipts: previous.confidenceReceipts } : {}),
        ...(normalized.adaptive && previous?.adaptiveSummary ? { adaptiveSummary: previous.adaptiveSummary } : {}),
      }
    : null;
  await persistTaskRoutingEntry(runtime.sessionStore, runtime.sessionId, state);
  runtime.config.taskRouting = state;
  return { status: "applied", routing: state };
}

export function parseTaskRoutingEntryData(data: unknown): TaskRoutingState | null | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const raw = (data as { routing?: unknown }).routing;
  if (raw === null) return null;
  const parsed = taskRoutingStateSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

/** Restores the task's own setting on resume. */
export async function restoreTaskRouting(runtime: AgentRuntimeInternal): Promise<void> {
  const store = runtime.sessionStore;
  if (!store?.sessionEntries || !isRoutableTask(runtime)) return;
  try {
    const entries = await store.sessionEntries({ sessionID: runtime.sessionId, type: SESSION_ENTRY_TASK_ROUTING });
    const parsed = parseTaskRoutingEntryData(entries.at(-1)?.data);
    if (parsed !== undefined) runtime.config.taskRouting = parsed;
    if (parsed?.adaptive) await restoreAdaptiveRouting(runtime);
  } catch (error) {
    runtime.logger?.warn("Task routing could not be read", {
      event: "task_routing.read_failed",
      module: "core.runtime",
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function persistTaskRoutingEntry(
  store: SessionStorePort | undefined,
  sessionId: SessionId,
  routing: TaskRoutingState | null,
): Promise<void> {
  if (!store?.saveSessionEntry) return;
  const timestamp = Date.now();
  await store.saveSessionEntry({
    id: `${sessionId}:${TASK_ROUTING_ENTRY_ID_SUFFIX}`,
    sessionID: sessionId,
    type: SESSION_ENTRY_TASK_ROUTING,
    touchSession: false,
    time: { created: timestamp, updated: timestamp },
    data: { routing },
  });
}

export async function emitTaskRoutingChanged(
  runtime: AgentRuntimeInternal,
  traceContext: TraceContext,
): Promise<void> {
  const payload: TaskRoutingChangedPayload = { routing: runtime.config.taskRouting ?? null };
  const event = runtime.createEvent(SessionEventType.TaskRoutingChanged, payload, traceContext);
  await runtime.appendEvent(event, traceContext);
}

export async function emitReviewLoopResult(
  runtime: AgentRuntimeInternal,
  state: Pick<RegularTurnLoopState, "events"> | undefined,
  payload: ReviewLoopResultPayload,
  traceContext: TraceContext,
): Promise<void> {
  const event = runtime.createEvent(
    SessionEventType.ReviewLoopResult,
    { ...payload, summary: payload.summary.slice(0, 2_000) },
    traceContext,
  );
  await runtime.appendEvent(event, traceContext);
  state?.events.push(event);
  runtime.logger?.info("Review loop result", {
    event: "review_loop.result",
    module: "core.runtime",
    kind: payload.kind,
    outcome: payload.outcome,
    round: payload.round,
    toolName: payload.toolName,
  });
}

/**
 * At the start of a user turn: whether it is a lead turn. A lead turn is counted and persisted
 * before its first request, so a crash never gives the task an extra lead turn.
 */
export async function admitTaskRoutingTurn(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
): Promise<void> {
  const routing = getTaskRouting(runtime);
  state.routingBaseModel = state.model;
  state.leadTurn = false;
  if (!routing || state.modelSelectionScope === "execution") return;
  if (!isLeadTurnAvailable(routing, routing.leadTurnsUsed)) return;
  state.leadTurn = true;
  const next: TaskRoutingState = { ...routing, leadTurnsUsed: routing.leadTurnsUsed + 1 };
  runtime.config.taskRouting = next;
  try {
    await persistTaskRoutingEntry(runtime.sessionStore, runtime.sessionId, next);
  } catch (error) {
    runtime.logger?.warn("Task routing lead count could not be saved", {
      event: "task_routing.persist_failed",
      module: "core.runtime",
      error: error instanceof Error ? error.message : String(error),
    });
  }
  await emitTaskRoutingChanged(runtime, state.turnTraceContext);
}

function modelKey(model: { providerId: unknown; modelId: unknown }): string {
  return JSON.stringify([String(model.providerId), String(model.modelId)]);
}

/** Switches the loop's model and announces it, like a fallback switch. */
export async function switchLoopModel(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  next: Model,
  rule: ModelRoutedPayload["rule"],
  explanation?: string[],
): Promise<void> {
  const payload: ModelRoutedPayload = {
    fromModel: { providerId: String(state.model.providerId), modelId: String(state.model.modelId) },
    toModel: { providerId: String(next.providerId), modelId: String(next.modelId) },
    rule,
    ...(explanation?.length ? { explanation } : {}),
  };
  state.model = next;
  // Prompt size, tool calling and the environment section follow the model of the step.
  state.turnRequestState.entries = rebuildContextPrefix(runtime, {
    model: next,
    turnRequestEntries: state.turnRequestState.entries,
  });
  runtime.logger?.info("Model step routed", {
    event: "task_routing.step_routed",
    module: "core.runtime",
    rule,
    fromProviderId: payload.fromModel.providerId,
    fromModelId: payload.fromModel.modelId,
    toProviderId: payload.toModel.providerId,
    toModelId: payload.toModel.modelId,
  });
  const event = runtime.createEvent(SessionEventType.ModelRouted, payload, state.turnTraceContext);
  await runtime.appendEvent(event, state.turnTraceContext);
  state.events.push(event);
}

/** Builds a routed model, or undefined (skipped once per turn and part with a notice). */
export async function buildRoutedModel(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  model: TaskRoutingModelRef,
  part: string,
): Promise<Model | undefined> {
  const cacheKey = `${part}:${modelKey(model)}`;
  state.routedModels ??= new Map();
  if (state.routedModels.has(cacheKey)) return state.routedModels.get(cacheKey) ?? undefined;
  const selection = resolveAdvisorRunSelection(runtime, toSelection(model));
  let built: Model | undefined;
  if (selection) {
    try {
      built = createTurnModel(runtime, { selection });
    } catch {
      built = undefined;
    }
  }
  state.routedModels.set(cacheKey, built ?? null);
  if (!built) {
    await emitReviewLoopResult(
      runtime,
      state,
      {
        kind: "routing",
        outcome: "skipped",
        summary: `${part} skipped: ${model.providerId}/${model.modelId} is not available`,
        model: { providerId: model.providerId, modelId: model.modelId },
      },
      state.turnTraceContext,
    );
  }
  return built;
}

/**
 * Applies the routing decision at the start of a model step, before the tool list and context
 * prefix are built. Never fails the step: an unusable routed model leaves the step on its model.
 */
export async function applyTaskRouteForStep(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
): Promise<void> {
  const routing = getTaskRouting(runtime);
  if (runtime.autoRoutingDecision?.hybrid) return;
  if (!routing || state.modelSelectionScope === "execution" || !state.routingBaseModel) return;
  // A step repeated without a new response (a fallback switch, images left out) keeps its model.
  if (state.lastRoutedStepIndex === state.modelStepCount) return;
  state.lastRoutedStepIndex = state.modelStepCount;
  if (state.refusalRetryModel) {
    if (modelKey(state.model) !== modelKey(state.refusalRetryModel)) {
      await switchLoopModel(runtime, state, state.refusalRetryModel, "refusal");
    }
    return;
  }
  // After a confidence handoff the rest of the turn stays on the handoff model
  // (specs/confidence-aware-handoff.md).
  if (state.confidenceHandoffModel) {
    if (modelKey(state.model) !== modelKey(state.confidenceHandoffModel)) {
      await switchLoopModel(runtime, state, state.confidenceHandoffModel, "confidence");
    }
    return;
  }
  const route = selectTaskRoute(routing, {
    leadTurn: state.leadTurn === true,
    stepIndex: state.modelStepCount,
    planMode: runtime.getPlanEnabled(),
  });
  // Shadow-first adaptive routing (specs/shadow-adaptive-routing-row1545.md): the shadow arm only
  // records; a promoted arm's valid choice replaces the static route for this step.
  if (routing.adaptive) {
    const staticModel = route.model ?? {
      providerId: String(state.routingBaseModel.providerId),
      modelId: String(state.routingBaseModel.modelId),
    };
    const plan = await decideAdaptiveStep(runtime, state, routing, {
      staticModel,
      available: async (model) => Boolean(await buildRoutedModel(runtime, state, model, "Adaptive route")),
    });
    if (plan.recorded) await emitTaskRoutingChanged(runtime, state.turnTraceContext);
    if (plan.target) {
      const base = state.routingBaseModel;
      const targetModel =
        plan.target.providerId === String(base.providerId) && plan.target.modelId === String(base.modelId)
          ? base
          : await buildRoutedModel(runtime, state, plan.target, "Adaptive route");
      if (targetModel && modelKey(targetModel) !== modelKey(state.model)) {
        state.adaptiveSwitches = (state.adaptiveSwitches ?? 0) + 1;
        await switchLoopModel(runtime, state, targetModel, "adaptive");
      }
      return;
    }
  }
  if (!route.rule) return;
  const target = route.model
    ? await buildRoutedModel(runtime, state, route.model, route.rule === "lead" ? "Lead model" : "Planner model")
    : state.routingBaseModel;
  if (!target || modelKey(target) === modelKey(state.model)) return;
  await switchLoopModel(runtime, state, target, route.rule);
}

/** The refusal retry model for this turn, or undefined when none applies. */
export async function resolveRefusalRetryModel(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
): Promise<Model | undefined> {
  const routing = getTaskRouting(runtime);
  if (!routing?.refusalRetry || state.refusalRetryModel) return undefined;
  const target = await buildRoutedModel(runtime, state, routing.refusalRetry.model, "Refusal retry");
  if (!target || modelKey(target) === modelKey(state.model)) return undefined;
  return target;
}
