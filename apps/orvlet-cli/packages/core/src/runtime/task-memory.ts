// Per-task memory switch (specs/instruction-controls.md). The session runtime owns the choice: it
// is stored as a session entry, applied to the running runtime (memory root, index and tools) and
// restored when the runtime resumes. The switch only turns memory off; it never enables memory that
// Settings, a temporary chat or the task type turned off.

import type { SessionId, SessionStorePort } from "@orvlet/contracts";
import { resolveEnabledProjectMemoryRoot } from "./helpers/project-memory.js";
import { loadProjectMemoryIndexContent } from "./methods/context.js";
import { loadPinnedMemoryContent } from "./helpers/project-memory-context.js";
import type { AgentRuntimeInternal } from "./internal.js";
import type { SetTaskMemoryResult, TaskMemoryState } from "./runtime-method-types.js";
export type { SetTaskMemoryResult, TaskMemoryState } from "./runtime-method-types.js";

export const SESSION_ENTRY_TASK_MEMORY = "runtime/task_memory";
const TASK_MEMORY_ENTRY_ID_SUFFIX = "runtime:task_memory";

/** Project memory is available to this task when the switch alone decides it. */
export function isTaskMemoryAvailable(runtime: Pick<AgentRuntimeInternal, "config" | "workspaceRoot">): boolean {
  const memory = runtime.config.memory;
  if (!memory) return false;
  return (
    resolveEnabledProjectMemoryRoot(
      { ...runtime.config, memory: { ...memory, taskEnabled: true } },
      runtime.workspaceRoot,
    ) !== undefined
  );
}

/** The switch state, or undefined when memory is not available to the task at all. */
export function getTaskMemoryState(
  runtime: Pick<AgentRuntimeInternal, "config" | "workspaceRoot">,
): TaskMemoryState | undefined {
  if (!isTaskMemoryAvailable(runtime)) return undefined;
  return { enabled: runtime.config.memory?.taskEnabled !== false };
}

export function parseTaskMemoryEntryData(data: unknown): TaskMemoryState | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const enabled = (data as { enabled?: unknown }).enabled;
  return typeof enabled === "boolean" ? { enabled } : undefined;
}

function applyTaskMemory(runtime: AgentRuntimeInternal, enabled: boolean): void {
  if (!runtime.config.memory) return;
  runtime.config.memory = { ...runtime.config.memory, taskEnabled: enabled };
  runtime.cachedTools = null;
}

/** Restores the task's own choice before the runtime's first turn after a resume. */
export async function restoreTaskMemorySelection(runtime: AgentRuntimeInternal): Promise<void> {
  const store = runtime.sessionStore;
  if (!store?.sessionEntries || !runtime.config.memory) return;
  try {
    const entries = await store.sessionEntries({ sessionID: runtime.sessionId, type: SESSION_ENTRY_TASK_MEMORY });
    const parsed = parseTaskMemoryEntryData(entries.at(-1)?.data);
    if (parsed) applyTaskMemory(runtime, parsed.enabled);
  } catch (error) {
    // Fail closed: a task whose choice cannot be read runs without memory rather than with it.
    applyTaskMemory(runtime, false);
    runtime.logger?.warn("Task memory choice could not be read; memory is off for this task", {
      event: "task_memory.read_failed",
      module: "core.runtime",
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Persists and applies the switch; the next model request uses it. */
export async function setTaskMemorySelection(
  runtime: AgentRuntimeInternal,
  enabled: boolean,
): Promise<SetTaskMemoryResult> {
  const current = getTaskMemoryState(runtime);
  if (!current) return { status: "unavailable" };
  if (current.enabled === enabled) return { status: "applied", enabled, changed: false };
  await persistTaskMemoryEntry(runtime.sessionStore, runtime.sessionId, enabled);
  applyTaskMemory(runtime, enabled);
  if (runtime.contextInitialized) {
    // Same refresh as `/reload` does for memory (specs/reload-command.md): the next request's
    // context prefix is rebuilt from these fields.
    runtime.memoryRoot = await runtime.loadProjectMemoryRoot(runtime.rootTraceContext);
    runtime.memoryIndexContent = await loadProjectMemoryIndexContent(runtime, runtime.memoryRoot);
    runtime.memoryPinnedContent = await loadPinnedMemoryContent(runtime, runtime.memoryRoot);
  }
  return { status: "applied", enabled, changed: true };
}

async function persistTaskMemoryEntry(
  store: SessionStorePort | undefined,
  sessionId: SessionId,
  enabled: boolean,
): Promise<void> {
  if (!store?.saveSessionEntry) return;
  const timestamp = Date.now();
  await store.saveSessionEntry({
    id: `${sessionId}:${TASK_MEMORY_ENTRY_ID_SUFFIX}`,
    sessionID: sessionId,
    type: SESSION_ENTRY_TASK_MEMORY,
    touchSession: false,
    time: { created: timestamp, updated: timestamp },
    data: { enabled },
  });
}
