// The session's deferred tool calls (specs/sdk-host-control.md, row 1828): one registry per runtime,
// stored with the session as the entry `runtime/deferred_tool_calls` so a resumed run still shows
// the pending calls.
import type { SessionEntryInfo } from "@orvlet/contracts";
import { DeferredToolRegistry, type DeferredToolCall } from "../permission/deferred-tool-calls.js";
import type { AgentRuntimeInternal } from "./internal.js";

export const SESSION_ENTRY_DEFERRED_TOOL_CALLS = "runtime/deferred_tool_calls";

const registries = new WeakMap<object, DeferredToolRegistry>();
const loaded = new WeakSet<object>();

export function deferredToolRegistryFor(runtime: AgentRuntimeInternal): DeferredToolRegistry {
  let registry = registries.get(runtime);
  if (!registry) {
    registry = new DeferredToolRegistry(async (calls) => {
      const store = runtime.sessionStore;
      if (!runtime.sessionPersisted || !store?.saveSessionEntry) return;
      const now = Date.now();
      const entry: SessionEntryInfo = {
        id: `${runtime.sessionId}:runtime-deferred-tool-calls`,
        sessionID: runtime.sessionId,
        type: SESSION_ENTRY_DEFERRED_TOOL_CALLS,
        touchSession: false,
        time: { created: now, updated: now },
        data: { calls },
      };
      await store.saveSessionEntry(entry).catch((error: unknown) => {
        runtime.logger?.warn("Deferred tool calls could not be stored", {
          event: "deferred_tool_calls.persist_failed",
          module: "core.runtime",
          error: error instanceof Error ? error.message : String(error),
        });
      });
    });
    registries.set(runtime, registry);
  }
  return registry;
}

/**
 * Loads the stored calls once. A resumed session restores lazily (at its first turn), so anything
 * that reads the calls before that - listing them, deciding one, starting the resumed run - loads
 * them first.
 */
export async function ensureDeferredToolCallsLoaded(runtime: AgentRuntimeInternal): Promise<void> {
  await restoreDeferredToolCalls(runtime);
}

/**
 * Restores the session's deferred calls from its latest entry (resume), once per runtime: a later
 * call (the lazy restore of the first turn) must not undo a decision made in the meantime.
 */
export async function restoreDeferredToolCalls(runtime: AgentRuntimeInternal): Promise<void> {
  if (loaded.has(runtime)) return;
  loaded.add(runtime);
  const entries = await runtime.sessionStore?.sessionEntries?.({
    sessionID: runtime.sessionId,
    type: SESSION_ENTRY_DEFERRED_TOOL_CALLS,
  });
  const data = entries?.at(-1)?.data as { calls?: unknown } | undefined;
  if (!Array.isArray(data?.calls)) return;
  const calls = data.calls.filter(
    (call): call is DeferredToolCall =>
      typeof call === "object" && call !== null && typeof (call as DeferredToolCall).toolCallId === "string" && typeof (call as DeferredToolCall).toolName === "string",
  );
  deferredToolRegistryFor(runtime).restore(calls);
}
