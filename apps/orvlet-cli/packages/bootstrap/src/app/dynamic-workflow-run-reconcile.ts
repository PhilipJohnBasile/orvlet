// ============================================================
// Dynamic Workflow Run Service: the orphan run When the structure is shrinking
// ============================================================
// dynamic-workflow-run-service.ts to the top oxlint max-lines The limit ( 400 Give the orphan
// (interruptedRunFailure / reconcileOrphanRuns)This document is disclosed; the public is still
// dynamic-workflow-run-service.ts Export. word meaning see the file head unchanged on that side 4.

import type { Logger } from "@orvlet/contracts";
import type { JournalStorePort, RunRecord, WorkflowErrorJson } from "@orvlet/dynamic-workflow";
import { supportsNonTerminalRunQuery } from "./dynamic-workflow-run-journal.js";
import {
  INTERRUPTED_FAILURE_CODE,
  TERMINAL_RUN_STATUSES,
} from "./dynamic-workflow-run-observation.js";

/**
 * The subset of deps needed for comparison (the shape of `DynamicWorkflowRunServiceDeps`, with the service injected).
 * Only these three and not the whole deps type: it reads only the journal and only the session, and an extra dependency would only render
 * "what it actually touches" invisible.
 */
interface DynamicWorkflowOrphanReconcileDeps {
  journal: JournalStorePort;
  parentSessionId: string;
  logger?: Logger;
}

/**
 * The failure code for `interrupted`. Written into `dwf_run.failure_json` in the engine's {@link WorkflowErrorJson} shape,
 * the same reading side as the engine's own failures), but the code is **exclusive**:
 *
 *   - it cannot be `DriverError` — the engine itself assigns that code ( dynamic-workflow-runtime/src/harness.ts),
 *     it distinguishes "process killed" from "the script really failed" only by the message text;
 *   - the state cannot be `cancelled` — that is the word for "user cancelled", and both can be resumed (the resume door recognises
 *     {@link INTERRUPTED_FAILURE_CODE}), but the word must remain distinguishable.
 */
function interruptedRunFailure(runId: string): WorkflowErrorJson {
  return {
    code: INTERRUPTED_FAILURE_CODE,
    message: `dynamic workflow run ${runId} was interrupted: the owning process exited before the run settled`,
  };
}

/**
 * An orphan who takes up his father’s session while building it run (A question once:
 * run-started After that the process was closed dwf_run to**to forever stop running**, while getTask/waitForTask not right
 * In this process registration run Return directly journal Snapshots, then restore session each journal He was told that he was “and still running.”
 * Never to be healed).
 *
 * Why the time is**The construction**: At this moment, the service unit is named under zero in flight run, therefore journal Any part of Ben session
 * Non-terminal lines may only be the remains of the death process; second-building is therefore natural and so on (there is no other than the terminal item).
 *
 * Three boundaries:
 *   - **Session-scoped only** (`deps.parentSessionId`): avoids terminating sibling processes from other sessions.
 *   - **Do not synthesize dwf_event**: the event log contract records events emitted by the engine; status authority belongs to the run itself, and `run-settled` is emitted by the engine, not the reconciler.
 *   - **Failures must not crash initialization**: reconciliation is a best-effort self-repair mechanism; log a warning on failure and continue.
 */
export function reconcileOrphanRuns(deps: DynamicWorkflowOrphanReconcileDeps): void {
  const { journal, logger, parentSessionId } = deps;
  if (!supportsNonTerminalRunQuery(journal)) {
    logger?.warn?.("Dynamic workflow orphan run reconciliation skipped", {
      event: "dynamic_workflow.run.reconcile_skipped",
      module: "bootstrap.app",
      reason: "journal_missing_list_non_terminal_runs",
    });
    return;
  }

  let orphans: RunRecord[];
  try {
    orphans = journal.listNonTerminalRuns(parentSessionId);
  } catch (error) {
    logger?.warn?.("Dynamic workflow orphan run query failed", {
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "dynamic_workflow.run.reconcile_failed",
      module: "bootstrap.app",
    });
    return;
  }

  for (const record of orphans) {
    // The final authority in this document ( TERMINAL_RUN_STATUSES): journal of status Filtering is just pre-scan.
    if (TERMINAL_RUN_STATUSES.has(record.status)) continue;
    try {
      // stopped(interrupted): Recoverable and with the user
      // cancel / the model side stops distinguishing — reason “the process is dead.” code this is the second evidence of the same fact.
      journal.updateRunStatus(record.runId, "stopped", {
        stopReason: "interrupted",
        failure: interruptedRunFailure(record.runId),
      });
      logger?.warn?.("Dynamic workflow run reconciled as interrupted", {
        event: "dynamic_workflow.run.reconciled_interrupted",
        module: "bootstrap.app",
        previousStatus: record.status,
        runId: record.runId,
      });
    } catch (error) {
      logger?.warn?.("Dynamic workflow orphan run reconciliation failed", {
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "dynamic_workflow.run.reconcile_failed",
        module: "bootstrap.app",
        runId: record.runId,
      });
    }
  }
}
