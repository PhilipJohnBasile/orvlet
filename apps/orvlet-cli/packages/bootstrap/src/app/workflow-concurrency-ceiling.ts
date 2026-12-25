// ============================================================
// workflow ceiling: CPU is the only realization of the value
// ============================================================
// `max(1, min(16, availableParallelism() − 2))`
// Each run has its own side of the world (submission time, fall), dwf_run, resume, and per-run process management.
// provider bar **start and ceiling**. The formula must be aggregated into a single function, not copied in the run service / snippet.
// service / legacy `Workflow` tools each move in three places, and being able to "run over" and "bury the ceiling" is not right.

import { availableParallelism as osAvailableParallelism } from "node:os";

/** The hard ceiling (within the legacy combination). */
const WORKFLOW_CONCURRENCY_CEILING_MAX = 16;
/** The number of cores left for the master agent and the host process. */
const RESERVED_PARALLELISM = 2;
/** Floor: on a dual-core machine, parallelism − 2 == 0, so at least one detector must keep running. */
const WORKFLOW_CONCURRENCY_FLOOR = 1;

/**
 * CPU ceiling. `availableParallelism` is injectable for testing a fixed number of cores (ground)/two hard-ceiling uses).
 */
export function resolveWorkflowConcurrencyCeiling(
  availableParallelism: () => number = osAvailableParallelism,
): number {
  return Math.max(
    WORKFLOW_CONCURRENCY_FLOOR,
    Math.min(WORKFLOW_CONCURRENCY_CEILING_MAX, availableParallelism() - RESERVED_PARALLELISM),
  );
}
