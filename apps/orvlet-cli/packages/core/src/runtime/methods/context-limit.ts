// Per-session context limit (specs/composer-controls.md, "Context size of a running task", row 2624): the user caps how
// many tokens of context this task may use, from the composer, while the task is working. The runtime owns the limit:
// it persists it as a session entry (restored on resume), records it on the ModelSelected event (additive
// `contextLimit`), and clamps the main chat model's window for every following model step, so compaction and the
// context meter follow it. The transcript is untouched; `null` returns to the model's own window.
import {
  SESSION_ENTRY_CONTEXT_LIMIT,
  type SessionEntryInfo,
  type SessionId,
  type TraceContext,
} from "@orvlet/contracts";
import { withServingContext } from "./context-expansion.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { RegularTurnLoopState } from "./turn-loop-state.js";

export const CONTEXT_LIMIT_MIN_TOKENS = 512;
export const CONTEXT_LIMIT_MAX_TOKENS = 10_000_000;

export function normalizeContextLimit(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= CONTEXT_LIMIT_MIN_TOKENS && value <= CONTEXT_LIMIT_MAX_TOKENS
    ? value
    : null;
}

export function buildContextLimitEntry(sessionId: SessionId, tokens: number | null): SessionEntryInfo {
  const timestamp = Date.now();
  return {
    id: `${sessionId}:runtime-context-limit`,
    sessionID: sessionId,
    type: SESSION_ENTRY_CONTEXT_LIMIT,
    touchSession: false,
    time: { created: timestamp, updated: timestamp },
    data: { tokens },
  };
}

/** The limit the user set for this task, or null for the model's own window. */
export function getContextLimit(this: AgentRuntimeInternal): number | null {
  return this.taskContextLimit ?? null;
}

/**
 * Sets (or with `null` clears) the context limit. Persists before the in-memory value changes, so a failed save
 * changes nothing; an unchanged value returns `changed: false` and records nothing. Allowed while a turn runs: the
 * next model step uses it.
 */
export async function setContextLimit(
  this: AgentRuntimeInternal,
  options: { tokens: number | null; traceContext?: TraceContext },
): Promise<{ changed: boolean; tokens: number | null }> {
  const tokens = options.tokens === null ? null : normalizeContextLimit(options.tokens);
  if (options.tokens !== null && tokens === null) {
    throw new Error(`The context limit must be a whole number from ${CONTEXT_LIMIT_MIN_TOKENS} to ${CONTEXT_LIMIT_MAX_TOKENS} tokens.`);
  }
  const previous = getContextLimit.call(this);
  if (previous === tokens) return { changed: false, tokens };
  if (this.sessionPersisted && this.sessionStore?.saveSessionEntry) {
    await this.sessionStore.saveSessionEntry(buildContextLimitEntry(this.sessionId, tokens));
  }
  this.taskContextLimit = tokens ?? undefined;
  const selection = this.getSessionModelSelection();
  this.logger?.info("Context limit set", { event: "context_limit.set", module: "core.runtime", limit: tokens, selectionKnown: Boolean(selection) });
  if (selection) {
    await this.emitModelSelected({
      modelSelection: selection,
      contextLimit: tokens,
      traceContext: options.traceContext ?? this.rootTraceContext,
    });
  }
  return { changed: true, tokens };
}

/** Restores the limit from the session's latest entry (resume). */
export async function restoreContextLimit(this: AgentRuntimeInternal): Promise<void> {
  const entries = await this.sessionStore?.sessionEntries?.({ sessionID: this.sessionId, type: SESSION_ENTRY_CONTEXT_LIMIT });
  const data = entries?.at(-1)?.data as { tokens?: unknown } | undefined;
  this.taskContextLimit = normalizeContextLimit(data?.tokens) ?? undefined;
}

/** The window the main chat model may use: the smaller of its own and the user's limit. */
export function effectiveContextWindow(modelWindow: number | undefined, limit: number | null): number | undefined {
  if (limit === null) return modelWindow;
  return modelWindow === undefined || modelWindow <= 0 ? limit : Math.min(modelWindow, limit);
}

/** Called each step before the compaction checks: clamps the step's model when it is the session's chat model. */
export function applyContextLimitForStep(runtime: AgentRuntimeInternal, state: RegularTurnLoopState): void {
  const limit = getContextLimit.call(runtime);
  if (limit === null) return;
  const selection = runtime.getSessionModelSelection();
  const model = state.model;
  if (!selection || model.providerId !== selection.providerId || model.modelId !== selection.modelId) return;
  const window = effectiveContextWindow(model.properties.contextWindow, limit);
  if (window !== undefined && window !== model.properties.contextWindow) state.model = withServingContext(model, window);
}
