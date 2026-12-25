/**
 * engine.ts has reached the oxlint max-lines limit (400); move out the run's three final routes
 * (completed / stopped / errored) and their shared finishRun.
 * This file is extracted; the public API is still exported from engine.ts.
 *
 * The free function {@link EngineState} reads engine state; WorkflowEngine's complete / stop /
 * failRun are just thin wrappers. first-wins via `isRunSettled()` is kept on the first line of each route.
 */

import type { EngineState } from "./engine-state.js";
import type { RunSettlementRecord, RunStatus, RunStopReason } from "./types.js";
import { WorkflowError } from "./types.js";

/**
 * The sandbox script successfully returns the top artifact, settling as completed.
 *
 * Asks may still be in flight when returning (`Promise.race` loser, no `await` on ask). They and the cancel
 * route are suspended: driver side cancelAsk, deferred rejects with Cancelled, supplements node-settled(cancelled).
 * The consequences of not handling this are threefold: scheduler liveNodes always retain the node, driver side turn continues to burn tokens,
 * and a journal node-dispatched event never waits for its node-settled.
 */
export function settleCompleted(state: EngineState, artifact: unknown): void {
  if (state.isRunSettled()) return;
  state.markSettled();
  state.abortInFlight(
    new WorkflowError("Cancelled", "Run completed; in-flight subagent tasks were abandoned."),
    true,
  );
  // The artifact will be produced by a single end-to-end repository; two writes will be made. The "completed but artifact lost" crash window, and the journal
  // Journal lines are the only persistence (`run-settled` was intentionally not simplified).
  finishRun(state, "completed", { result: artifact });
  state.resolveSettled({ status: "completed", artifact });
}

/**
 * External stop: stop in-flight ask (deferred rejects with Cancelled, supplements node-settled(cancelled)), run
 * settles as `stopped(reason)`; finished journal entries are retained (can resume). Four reasons follow the same path:
 * `user` / `model` (cancel entry comes from initiator), `interrupted` (harness sandbox failure),
 * `provider` (deterministic model-side error reported by the driver via `stopRun`). `error` only on the latter two.
 */
export function settleStopped(
  state: EngineState,
  reason: RunStopReason,
  error?: WorkflowError,
  supersededBy?: string,
): void {
  if (state.isRunSettled()) return;
  state.markSettled();
  state.abortInFlight(new WorkflowError("Cancelled", "Run stopped."), true);
  // `superseded` lacks the same successor id and cause:
  // Stopped. The cover is rewritten, and in two parts one "ja" is superseded, but I don't know who was replaced.
  finishRun(state, "stopped", {
    stopReason: reason,
    ...(supersededBy === undefined ? {} : { supersededBy }),
    ...(error === undefined ? {} : { failure: error.toJSON() }),
  });
  state.resolveSettled({
    status: "stopped",
    reason,
    ...(supersededBy === undefined ? {} : { supersededBy }),
    ...(error === undefined ? {} : { error }),
  });
}

/** run-level failure (script error): stop in-flight ask (reject with run error); run settles as errored. */
export function settleFailed(state: EngineState, error: WorkflowError): void {
  if (state.isRunSettled()) return;
  state.markSettled(error);
  state.abortInFlight(error, false);
  finishRun(state, "errored", { failure: error.toJSON() });
  state.resolveSettled({ status: "errored", error });
}

/**
 * The `run-settled` event carries only {status, stopReason?, error?}: it does not reach the high-frequency progressive pipeline, only falls into the journal.
 *
 * The three final routes are disposed by the driver only once here, so first-wins is naturally established.
 * `run-settled` is **afterward**: dispose releases resources after settlement (actor runtime close chain, not part of settlement),
 * so the event log does not get an extra entry because of it.
 */
function finishRun(state: EngineState, status: RunStatus, settlement?: RunSettlementRecord): void {
  state.journal.updateRunStatus(state.runId, status, settlement);
  state.record({
    type: "run-settled",
    status,
    ...(settlement?.stopReason === undefined ? {} : { stopReason: settlement.stopReason }),
    ...(settlement?.supersededBy === undefined ? {} : { supersededBy: settlement.supersededBy }),
    ...(settlement?.failure === undefined ? {} : { error: settlement.failure }),
  });
  state.driver.dispose?.();
}
