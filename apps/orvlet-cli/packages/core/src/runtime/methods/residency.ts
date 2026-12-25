import type { AgentRuntimeInternal } from "../internal.js";

/**
 * The registration covers runtime-owned work through the current synchronous call stack.
 *
 * session previously only observed the active turn and task registry; detached Promises such as title, MCP startup,
 * ledger writes are not in either, so while they may still be reading the runtime it is considered idle and closed.
 * The count must be incremented synchronously at the same point the Promise starts, and released only in finally.
 */
export function trackResidencyBlockingWork<T>(
  this: AgentRuntimeInternal,
  work: Promise<T>,
): Promise<T> {
  this.residencyBlockingWorkCount += 1;
  return work.finally(() => {
    this.residencyBlockingWorkCount = Math.max(0, this.residencyBlockingWorkCount - 1);
  });
}

/** Session only consumes this as a constant; adding it to the sidecar no longer modifies the bootstrap list of guesses. */
export function hasResidencyBlockingWork(this: AgentRuntimeInternal): boolean {
  return (
    this.hasActiveOrQueuedTurnWork() ||
    this.hasRunningBackgroundTasks() ||
    this.residencyBlockingWorkCount > 0 ||
    (this.memoryExtractionScheduler?.hasPendingWork() ?? false)
  );
}
