// `/reset-cache`: a fresh provider prompt cache for the task, same transcript
// (specs/provider-neutral-models.md, "`/reset-cache`"). The runtime owns the session's cache
// generation; the prompt cache scope (and so the derived key, slot or session header) changes with
// it. It runs as a local command turn of its own, like `/reload`.

import type { SessionId, SessionStorePort } from "@orvlet/contracts";
import type { TraceContext, TurnId } from "../deps.js";
import type { TurnResult } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { runLocalNoticeTurn } from "./local-notice-turn.js";

export const SESSION_ENTRY_PROMPT_CACHE_GENERATION = "runtime/prompt_cache_generation";
const PROMPT_CACHE_ENTRY_ID_SUFFIX = "runtime:prompt_cache_generation";

export const RESET_CACHE_DONE_REPLY =
  "Started a fresh provider cache for this task. The conversation is unchanged; the next request rebuilds the model's cache.";
export const RESET_CACHE_NO_KEY_REPLY =
  "This provider keeps no per-task cache key; nothing to reset. The conversation is unchanged.";
const RESET_CACHE_CHILD_REPLY = "/reset-cache is not available in a subagent or workflow actor task.";

function parseGeneration(data: unknown): number | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const value = (data as { generation?: unknown }).generation;
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/** Restores the session's cache generation on resume (a missing entry keeps generation 0). */
export async function restorePromptCacheGeneration(
  runtime: Pick<AgentRuntimeInternal, "sessionStore" | "sessionId" | "logger"> & {
    promptCacheGeneration?: number;
  },
): Promise<void> {
  const store = runtime.sessionStore;
  if (!store?.sessionEntries) return;
  try {
    const entries = await store.sessionEntries({
      sessionID: runtime.sessionId,
      type: SESSION_ENTRY_PROMPT_CACHE_GENERATION,
    });
    const generation = parseGeneration(entries.at(-1)?.data);
    if (generation !== undefined) runtime.promptCacheGeneration = generation;
  } catch (error) {
    runtime.logger?.warn("Prompt cache generation could not be read", {
      event: "prompt_cache.generation.read_failed",
      module: "core.runtime",
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function persistGeneration(
  store: SessionStorePort | undefined,
  sessionId: SessionId,
  generation: number,
): Promise<void> {
  if (!store?.saveSessionEntry) return;
  const timestamp = Date.now();
  await store.saveSessionEntry({
    id: `${sessionId}:${PROMPT_CACHE_ENTRY_ID_SUFFIX}`,
    sessionID: sessionId,
    type: SESSION_ENTRY_PROMPT_CACHE_GENERATION,
    touchSession: false,
    time: { created: timestamp, updated: timestamp },
    data: { generation },
  });
}

/**
 * Whether the task's current model's provider accepts a per-task prompt cache key. Without a model
 * catalog (tests, embedders) the generation still rotates: a new key is harmless.
 */
function providerAcceptsCacheKey(runtime: AgentRuntimeInternal): boolean {
  const selection = runtime.getSessionModelSelection();
  const catalog = runtime.modelCatalogPort;
  if (!selection || !catalog) return true;
  const entry = catalog
    .listModels()
    .find(
      (candidate) =>
        candidate.providerId === String(selection.providerId) &&
        candidate.modelId === String(selection.modelId),
    );
  return entry?.acceptsPromptCacheKey === true;
}

export async function executeResetCacheCommand(
  this: AgentRuntimeInternal,
  input: string,
  turnId: TurnId,
  turnTraceContext: TraceContext,
  abortSignal?: AbortSignal,
  inputId?: string,
): Promise<TurnResult> {
  return runLocalNoticeTurn(this, {
    input,
    turnId,
    traceContext: turnTraceContext,
    ...(abortSignal ? { abortSignal } : {}),
    ...(inputId ? { inputId } : {}),
    logEvent: "prompt_cache.reset",
    label: "Reset cache",
    produce: async () => {
      if (this.config.subagentContext || this.config.workflowActor) return RESET_CACHE_CHILD_REPLY;
      if (!providerAcceptsCacheKey(this)) return RESET_CACHE_NO_KEY_REPLY;
      const generation = (this.promptCacheGeneration ?? 0) + 1;
      await persistGeneration(this.sessionStore, this.sessionId, generation);
      this.promptCacheGeneration = generation;
      return RESET_CACHE_DONE_REPLY;
    },
  });
}
