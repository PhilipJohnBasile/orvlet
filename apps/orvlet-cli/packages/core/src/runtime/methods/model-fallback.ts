// Model fallback chains (specs/provider-neutral-models.md "Model fallback").
//
// When a turn's model request fails with a rate-limit, quota, overload or server error before any
// output, the step is repeated on the next model of the turn's fallback list. Each model is tried
// at most once per turn, the switch is announced with a ModelFallback event and logged, and the
// session's selected model is never changed.

import {
  describeModelFallbackCause,
  isModelFallbackEligibleFailure,
  SessionEventType,
  type Model,
  type ModelFallbackPayload,
  type ModelSelection,
  type TraceContext,
} from "@orvlet/contracts";
import type { FallbackModelRef } from "@orvlet/shared/model-config";
import type { AgentRuntimeInternal } from "../internal.js";
import { rebuildContextPrefix } from "./context-refresh.js";
import type { RegularTurnLoopState } from "./turn-loop-state.js";
import { createTurnModel } from "./turn-model.js";
import type { TurnModelFallbackState } from "../runtime-method-types.js";
import { modelCircuitRegistry } from "./model-circuit-breaker.js";
export type { TurnModelFallbackState } from "../runtime-method-types.js";

interface FallbackFailure {
  readonly reason?: unknown;
  readonly retryable?: unknown;
  readonly statusCode?: unknown;
}

function modelKey(model: { providerId: unknown; modelId: unknown }): string {
  return JSON.stringify([String(model.providerId), String(model.modelId)]);
}

function ensureFallbackState(state: RegularTurnLoopState): TurnModelFallbackState {
  const currentKey = modelKey(state.model);
  const existing = state.modelFallback;
  // A model chosen by the user mid-turn starts its own list; a fallback in use keeps the origin's.
  if (existing && (existing.originKey === currentKey || existing.tried.has(currentKey))) {
    return existing;
  }
  const created: TurnModelFallbackState = {
    originKey: currentKey,
    chain: state.model.properties.fallbackModels ?? [],
    tried: new Set([currentKey]),
  };
  state.modelFallback = created;
  return created;
}

/**
 * The next fallback model this turn can use, or undefined. Entries that are not configured, are
 * disabled, or cannot be built are skipped with a log entry and never tried again in this turn.
 */
export function peekModelFallback(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
): { readonly model: Model; readonly selection: ModelSelection } | undefined {
  const fallback = ensureFallbackState(state);
  if (fallback.next !== undefined) return fallback.next ?? undefined;
  for (const entry of fallback.chain) {
    const key = modelKey(entry);
    if (fallback.tried.has(key)) continue;
    if (!modelCircuitRegistry(runtime).get(entry.providerId, entry.modelId).isAvailable()) {
      // Tripped by consecutive failures: skipped for this turn; a later turn tries it again after the cooldown.
      fallback.tried.add(key);
      logSkippedFallback(runtime, entry, "its circuit is open after repeated failures");
      continue;
    }
    const catalogEntry = runtime.modelCatalogPort
      ?.listModels()
      .find((model) => model.providerId === entry.providerId && model.modelId === entry.modelId);
    const unusable =
      runtime.modelCatalogPort === undefined
        ? "the model catalog is unavailable"
        : catalogEntry === undefined
          ? "the model is not configured"
          : catalogEntry.disabledReason;
    if (unusable) {
      fallback.tried.add(key);
      logSkippedFallback(runtime, entry, unusable);
      continue;
    }
    const reasoningLevel =
      catalogEntry?.defaultReasoningLevel ?? catalogEntry?.reasoningLevels.at(-1);
    const selection: ModelSelection = {
      providerId: entry.providerId,
      modelId: entry.modelId,
      ...(reasoningLevel ? { options: { reasoningLevel } } : {}),
    };
    try {
      const model = createTurnModel(runtime, { selection });
      fallback.next = { model, selection };
      return fallback.next;
    } catch (error) {
      fallback.tried.add(key);
      logSkippedFallback(runtime, entry, error instanceof Error ? error.message : String(error));
    }
  }
  fallback.next = null;
  return undefined;
}

/**
 * Switches the turn to its next fallback model when the failure qualifies. Returns false (and
 * changes nothing) when the failure is not a fallback case or no fallback is left; the caller then
 * fails the step as before.
 */
export async function switchToModelFallback(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  input: { readonly error: unknown; readonly traceContext: TraceContext },
): Promise<boolean> {
  const failure = readFallbackFailure(input.error);
  if (!failure || !isModelFallbackEligibleFailure(failure)) return false;
  recordModelCircuitFailure(runtime, state.model);
  const next = peekModelFallback(runtime, state);
  if (!next) return false;
  const fallback = ensureFallbackState(state);
  const failedModel = state.model;
  fallback.tried.add(modelKey(next.model));
  fallback.next = undefined;

  const payload: ModelFallbackPayload = {
    fromModel: { providerId: String(failedModel.providerId), modelId: String(failedModel.modelId) },
    toModel: { providerId: String(next.model.providerId), modelId: String(next.model.modelId) },
    cause: describeModelFallbackCause(failure),
    reason: String(failure.reason),
    ...(typeof failure.statusCode === "number" ? { statusCode: failure.statusCode } : {}),
  };
  runtime.logger?.warn("Model request failed; switching the turn to a fallback model", {
    event: "model.fallback.switched",
    module: "core.runtime",
    status: "completed",
    fromProviderId: payload.fromModel.providerId,
    fromModelId: payload.fromModel.modelId,
    toProviderId: payload.toModel.providerId,
    toModelId: payload.toModel.modelId,
    reason: payload.reason,
    statusCode: payload.statusCode,
  });
  const event = runtime.createEvent(SessionEventType.ModelFallback, payload, input.traceContext);
  await runtime.appendEvent(event, input.traceContext);
  state.events.push(event);

  state.model = next.model;
  // Prompt size, tool calling and the environment section follow the model of the step.
  state.turnRequestState.entries = rebuildContextPrefix(runtime, {
    model: next.model,
    turnRequestEntries: state.turnRequestState.entries,
  });
  return true;
}

/** Whether a fallback-eligible failure of the next request should switch models instead of retrying. */
export function hasModelFallback(runtime: AgentRuntimeInternal, state: RegularTurnLoopState): boolean {
  return peekModelFallback(runtime, state) !== undefined;
}

/** The adapter's classification carried on the thrown error (its own fields or `context`). */
export function readFallbackFailure(error: unknown): FallbackFailure | undefined {
  let current = error;
  const seen = new WeakSet<object>();
  for (let depth = 0; depth <= 6; depth += 1) {
    if (current === null || typeof current !== "object" || seen.has(current)) return undefined;
    seen.add(current);
    const record = current as Record<string, unknown>;
    const context =
      record.context !== null && typeof record.context === "object" && !Array.isArray(record.context)
        ? (record.context as Record<string, unknown>)
        : undefined;
    if (typeof context?.reason === "string") {
      return { reason: context.reason, retryable: context.retryable, statusCode: context.statusCode };
    }
    current = record.cause ?? record.lastError ?? record.error;
  }
  return undefined;
}

function logSkippedFallback(
  runtime: AgentRuntimeInternal,
  entry: FallbackModelRef,
  reason: string,
): void {
  runtime.logger?.warn("Fallback model is unavailable; skipping it", {
    event: "model.fallback.skipped",
    module: "core.runtime",
    status: "completed",
    providerId: entry.providerId,
    modelId: entry.modelId,
    reason,
  });
}

/** Deterministic 0-99 bucket of a turn, so the canary share is stable for the same turn id. */
export function canaryBucket(key: string): number {
  let hash = 2166136261;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash % 100;
}

/**
 * Row 2661: at the first step of a turn, a model that names a canary candidate sends `percent` of its
 * turns (by a hash of the turn id) to the candidate, unless the candidate's circuit is open after repeated
 * failures, which is the automatic rollback. The decision is recorded as a ModelFallback event with the
 * reason `canary` so the transcript and log show which model answered and why.
 */
export async function maybeStartOnCanary(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  turnKey: string,
  traceContext: TraceContext,
): Promise<boolean> {
  const canary = state.model.properties.canaryModel;
  if (!canary || state.modelFallback !== undefined) return false;
  if (canaryBucket(`${turnKey}`) >= canary.percent) return false;
  if (!modelCircuitRegistry(runtime).get(canary.providerId, canary.modelId).isAvailable()) return false;
  const catalogEntry = runtime.modelCatalogPort
    ?.listModels()
    .find((model) => model.providerId === canary.providerId && model.modelId === canary.modelId);
  if (!catalogEntry || catalogEntry.disabledReason) return false;
  const reasoningLevel = catalogEntry.defaultReasoningLevel ?? catalogEntry.reasoningLevels.at(-1);
  const selection: ModelSelection = {
    providerId: canary.providerId,
    modelId: canary.modelId,
    ...(reasoningLevel ? { options: { reasoningLevel } } : {}),
  };
  let candidate: Model;
  try {
    candidate = createTurnModel(runtime, { selection });
  } catch (error) {
    logSkippedFallback(runtime, canary, error instanceof Error ? error.message : String(error));
    return false;
  }
  const current = state.model;
  const payload: ModelFallbackPayload = {
    fromModel: { providerId: String(current.providerId), modelId: String(current.modelId) },
    toModel: { providerId: String(candidate.providerId), modelId: String(candidate.modelId) },
    cause: "canary",
    reason: "canary",
  };
  runtime.logger?.warn("Turn sent to the canary model", {
    event: "model.canary.selected",
    module: "core.runtime",
    status: "completed",
    fromModelId: payload.fromModel.modelId,
    toModelId: payload.toModel.modelId,
    percent: canary.percent,
  });
  const event = runtime.createEvent(SessionEventType.ModelFallback, payload, traceContext);
  await runtime.appendEvent(event, traceContext);
  state.events.push(event);
  // The canary is not the turn's origin: failures fall back along the origin model's own list.
  state.modelFallback = {
    originKey: modelKey(current),
    chain: current.properties.fallbackModels ?? [],
    tried: new Set([modelKey(current), modelKey(candidate)]),
  };
  state.model = candidate;
  state.turnRequestState.entries = rebuildContextPrefix(runtime, {
    model: candidate,
    turnRequestEntries: state.turnRequestState.entries,
  });
  return true;
}

/** Counts one fallback-eligible failure against the model (also when no fallback is left). */
export function recordModelCircuitFailure(runtime: AgentRuntimeInternal, model: { providerId: unknown; modelId: unknown }): void {
  modelCircuitRegistry(runtime).get(model.providerId, model.modelId).recordFailure();
}

/** A completed request closes the model's circuit. */
export function recordModelCircuitSuccess(runtime: AgentRuntimeInternal, model: { providerId: unknown; modelId: unknown }): void {
  modelCircuitRegistry(runtime).get(model.providerId, model.modelId).recordSuccess();
}

/**
 * Before a step: when the turn's current model has a tripped circuit and a healthy fallback exists,
 * switch to the fallback without sending the doomed request. Returns whether it switched.
 */
export async function skipTrippedModel(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  traceContext: TraceContext,
): Promise<boolean> {
  const current = state.model;
  if (modelCircuitRegistry(runtime).get(current.providerId, current.modelId).isAvailable()) return false;
  const next = peekModelFallback(runtime, state);
  if (!next) return false;
  const fallback = ensureFallbackState(state);
  fallback.tried.add(modelKey(next.model));
  fallback.next = undefined;
  const payload: ModelFallbackPayload = {
    fromModel: { providerId: String(current.providerId), modelId: String(current.modelId) },
    toModel: { providerId: String(next.model.providerId), modelId: String(next.model.modelId) },
    cause: "repeated failures",
    reason: "circuit_open",
  };
  runtime.logger?.warn("Model circuit is open; sending the step to a fallback model", {
    event: "model.fallback.circuit",
    module: "core.runtime",
    status: "completed",
    fromProviderId: payload.fromModel.providerId,
    fromModelId: payload.fromModel.modelId,
    toProviderId: payload.toModel.providerId,
    toModelId: payload.toModel.modelId,
  });
  const event = runtime.createEvent(SessionEventType.ModelFallback, payload, traceContext);
  await runtime.appendEvent(event, traceContext);
  state.events.push(event);
  state.model = next.model;
  state.turnRequestState.entries = rebuildContextPrefix(runtime, {
    model: next.model,
    turnRequestEntries: state.turnRequestState.entries,
  });
  return true;
}
