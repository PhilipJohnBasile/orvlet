// Undo of a memory change the user asked for from the conversation (specs/agent-memory.md, "Memory
// changes are visible and can be undone"). The file memory store restores the files from the
// change's journal; the runtime refreshes the memory index and pinned memories for the next request
// and records the undo as a session event.

import { SessionEventType, type MemoryChangeUndonePayload } from "@orvlet/contracts";

import { FileMemoryStore, MemoryStoreError } from "../memory/store.js";
import { loadPinnedMemoryContent } from "./helpers/project-memory-context.js";
import { resolveEnabledProjectMemoryRoot } from "./helpers/project-memory.js";
import type { AgentRuntimeInternal } from "./internal.js";
import { loadProjectMemoryIndexContent } from "./methods/context.js";
import type { UndoMemoryChangeResult } from "./runtime-method-types.js";
export type { UndoMemoryChangeResult } from "./runtime-method-types.js";

export async function undoMemoryChange(runtime: AgentRuntimeInternal, changeId: string): Promise<UndoMemoryChangeResult> {
  const memoryRoot = runtime.memoryRoot ?? resolveEnabledProjectMemoryRoot(runtime.config, runtime.workspaceRoot);
  if (!memoryRoot || !runtime.fileSystemPort) return { status: "unavailable" };
  let names: string[];
  try {
    const journal = await new FileMemoryStore({ fileSystem: runtime.fileSystemPort, rootDir: memoryRoot }).undoChange(changeId);
    names = journal.names;
  } catch (error) {
    if (error instanceof MemoryStoreError) return { status: "failed", message: error.message };
    throw error;
  }
  if (runtime.contextInitialized) {
    // Same refresh as `/reload` does for memory: the next request carries the restored state.
    runtime.memoryIndexContent = await loadProjectMemoryIndexContent(runtime, memoryRoot);
    runtime.memoryPinnedContent = await loadPinnedMemoryContent(runtime, memoryRoot);
  }
  const payload: MemoryChangeUndonePayload = { changeId, names };
  await runtime.appendEvent(
    runtime.createEvent(SessionEventType.MemoryChangeUndone, payload, runtime.rootTraceContext),
    runtime.rootTraceContext,
  );
  // Counts only: memory names and content stay out of the logs.
  runtime.logger?.info("Memory change undone", { event: "memory.change.undone", module: "core.memory", files: names.length });
  return { status: "undone", names };
}
