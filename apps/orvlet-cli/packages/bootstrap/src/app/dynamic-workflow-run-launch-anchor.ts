// ============================================================
// The starting point for `dwf run`
// ============================================================
// The child agent starts `agent_step` from this run's next-round point inputId,
// 0 is the persisted SQL journal event `run-launched`; it is written only once when the run is constructed:
//   - This document is parsed at submission time (activity wheel) / directly started value / the run's advance point / the bottom value)
//     transferred to the engine;
//   - resume reads the progress fields of the same run from the journal; this is the only point in the lifecycle.
//
// The same event also contains three homogeneous pieces of host metadata: the snapshot declaration phase table (`phaseNames`), this run's child agent
// The selected `subagentModel` and the written script document (`scriptPath`). These four are written only when the run is built; the engine never reads them, and they are all NULL in SQL — there are no such columns on `dwf_run`.
// No corresponding column.

import type { TraceContext } from "@orvlet/contracts";
import type { JournalStorePort } from "@orvlet/dynamic-workflow";
import { uuidv7 } from "@orvlet/shared";

export interface RunLaunchAnchor {
  /** The `inputId` of the run started in that round (the center directly launches a UUID v7). */
  inputId: string;
}

/**
 * Written into the engine's `run-launched` payload: the anchor + the phase-name snapshot + this run's sub-agent choice (`subagentModel`, the canonical picker string
 * `providerId/modelId[$reasoningLevel]`).
 *
 * The latter two are **not** part of the anchor: a resumed run follows the original inputId, but new runs never use
 * the original model (the "forgetting follows the original" case is the tool-side three-stage, handled by `AmendWorkflow`'s `resolveInput`) —
 * so they are joined in at submit together with the shell's own anchor, not joined by {@link resolveLaunchAnchor}.
 */
export interface RunLaunch extends RunLaunchAnchor {
  phaseNames?: string[];
  subagentModel?: string;
  /**
   * The absolute path of the script document for this run. As with the phase table,
   * the subagent type differs from the sub-point: the amendment is **which document was modified this time**, never inherited from the front drive.
   */
  scriptPath?: string;
  /** As with `phaseNames`: the "concurrent" table is matched by position (the sub-tables point at the same table); this holds only while building the run whose lifecycle lands in the journal. */
  phaseAlongside?: number[][];
}

/**
 * Read the run anchor back from the journal: the first `run-launched`. A run started before the upgrade has no such event → `undefined`,
 * and the caller does not use `launchInputId` (the facts are not in `workflow.lifecycle`; the child does not report and does not replace).
 *
 * Stop at the first `run-started` (engine recording order, so only the first few entries of the journal are read
 * into memory, not the whole journal); `RUN_LAUNCH_ANCHOR_SCAN_LIMIT` leaves the remainder so that future run events are not built again.
 */
const RUN_LAUNCH_ANCHOR_SCAN_LIMIT = 8;

export function readRunLaunchAnchor(
  journal: JournalStorePort,
  runId: string,
): RunLaunchAnchor | undefined {
  for (const stored of journal.listEvents(runId, { limit: RUN_LAUNCH_ANCHOR_SCAN_LIMIT })) {
    if (stored.event.type === "run-launched") return { inputId: stored.event.inputId };
  }
  return undefined;
}

/**
 * Read back this run's subagent type from the journal: the `subagentModel` on the same `run-launched`. On resume, both the read and the cold return are based on the same baseline —
 * it is zero in SQL; `dwf_run` has no such column. If the agent is absent, the run uses the session model; this also applies
 * to runs started before the upgrade).
 *
 * The same scan, the same upper limit, but **do not hang** {@link RunLaunchAnchor} on:
 * {@link resolveLaunchAnchor} allows the repair run to inherit from the front drive, and the model is never inherited — that is,
 * the three states (undefined = inherit from the front drive, null = fall back to the session model, value = use the value that happens to be set
 * by `AmendWorkflow`'s resolveInput R, and `max_concurrency` takes the same argument.
 */
export function readRunSubagentModel(journal: JournalStorePort, runId: string): string | undefined {
  for (const stored of journal.listEvents(runId, { limit: RUN_LAUNCH_ANCHOR_SCAN_LIMIT })) {
    if (stored.event.type === "run-launched") return stored.event.subagentModel;
  }
  return undefined;
}

/**
 * from journal Read back the book run Screenshots: The same `run-launched` on `scriptPath`. The two cold routes that are read according to this
 * Returning the same absolute path — 0 is SQL, `dwf_run` this is the absence, this is the absences run no edited script files
 * (Projects that cannot be written in the draft, initiated before this character run).
 *
 * and {@link readRunSubagentModel} The same scan, the same top limit, the same**I didn’t want to hang up**
 * {@link RunLaunchAnchor} Up: the curve point will be modified along the run, and the front drive script route is directed to the old script,
 * The next time the model is to edit a file that is no longer running.
 */
export function readRunScriptPath(journal: JournalStorePort, runId: string): string | undefined {
  for (const stored of journal.listEvents(runId, { limit: RUN_LAUNCH_ANCHOR_SCAN_LIMIT })) {
    if (stored.event.type === "run-launched") return stored.event.scriptPath;
  }
  return undefined;
}

/**
 * The priority of the submission is:
 *   1. Repair of the course (`resume_from`) the followers **the advance** of the point — all of the same work step hanging the same one message;
 *   2. The calling is clearly given `launchInputId`(Direct start: with controlOnly Start the wheel to share one UUID v7);
 *   3. Father runtime The Activity Wheel inputId (Talk to CreateWorkflow: The tool is performed in that round);
 *   4. The bottom is one UUID v7 (CLI, Without active wheels hosts, front drivers without a turnpoint modification).
 */
export function resolveLaunchAnchor(input: {
  requested?: string;
  trace: TraceContext;
  resolveLaunchInputId?: (trace: TraceContext) => string | undefined;
  predecessor?: RunLaunchAnchor;
  mint?: () => string;
}): RunLaunchAnchor {
  if (input.predecessor !== undefined) return input.predecessor;
  const inputId =
    input.requested ?? input.resolveLaunchInputId?.(input.trace) ?? (input.mint ?? uuidv7)();
  return { inputId };
}
