// ============================================================
// Dynamic Workflow Run cold replay: journal → same progress load as live
// ============================================================
// `workflowRuns` projections are only one source of memory
// After reopening it is empty; and every dwf_event event on the engine—and in live, the feed to the projection—is the same linear sequence.
// The modules rebuild them in journal order into DynamicWorkflowRunProgressPayload for cold load
// In-memory events feed the same reducer; the projection after restart is bit-for-bit identical.
//
// Independence as a module, not as a plug: observation.ts's chain (toProgressPayload) is in launch.ts, while launch.ts
// already imports observation.ts (the literal reverse import is a cycle).

import type { DwfRunSessionListItem } from "@orvlet/adapters/storage";
import type { DynamicWorkflowRunProgressPayload } from "@orvlet/contracts";
import type { JournalStorePort, RunEvent, StoredEvent } from "@orvlet/dynamic-workflow";
import { toProgressPayload } from "./dynamic-workflow-run-launch.js";
import { TERMINAL_RUN_STATUSES } from "./dynamic-workflow-run-observation.js";

/**
 * All the progress of a single run, in journal sequence order.
 *
 * **Accounting by behaviour**: the end (completed / errored / stopped) returns `run-settled` one last time
 * always in line — a later `run-settled` (if any) replaces it; if there is none after, there is none (process death; orphan crossings only rewrite)
 * — deliberately not synthesized, the journal contract being "whatever the engine has emitted". The same welding chain, the same resumable
 * word (inside `toProgressPayload`); the reducer's `run-settled` branch is entirely unified, and there is no need for a second
 * carrier. The payload is **only in this return value**, never written into `dwf_event`.
 *
 * The termination words (completed / errored / stopped) map only when
 * the codec does the mapping; the `dwf_event` payload is the same JSON — the old words written before `run-settled`
 * `cancelled` / `failed`. If a later one already has `run-settled`, it is no longer synthesized; feeding the old words to the reducer,
 * the reducer does not know the words, and the runs are left running: the card stays lit, and Cancel can cancel. The back and the back
 * are the only authority (the codec has already translated the old words into new ones), so all derivation comes from this line; if the event vocabulary changes again, the cold replay will not
 * lie again about the old run: the two paths yield the same payload byte for byte (the engine's own `run-settled` brings only
 * the four fields above the line; the live and cold-replay agreement is unchanged.
 *
 * `concurrencyCeiling` is **mandatory**, not optional: it is a field on the `run-started` payload, and the live path
 * has it present (counted at launch), so dropping it here would leave the cold-replay payload one key short of the live one — whereas
 * "both sides are equal bit for bit" is the only contract in this module: `resolveWorkflowConcurrencyCeiling`.
 */
export function replayRunProgress(
  row: DwfRunSessionListItem,
  journal: Pick<JournalStorePort, "listEvents">,
  concurrencyCeiling: number,
): DynamicWorkflowRunProgressPayload[] {
  return replayRunProgressFromEvents(row, journal.listEvents(row.runId, {}), concurrencyCeiling);
}

/**
 * The same welding chain, but the events are **pre-read** by the caller and passed in.
 *
 * There is only one reason for existence: `getRunDetail` must be given the same run context as at the moment of the event,
 * so both sides call `listEvents` once,
 * paying for the same data twice—this read is the most expensive part of a long run.
 *
 * The input must be **all events of the run, in sequence order** (that is, the return of `listEvents(runId, {})`,
 * The back-calculation replacement logic depends on "the last is the last".
 */
export function replayRunProgressFromEvents(
  row: DwfRunSessionListItem,
  stored: readonly StoredEvent[],
  concurrencyCeiling: number,
): DynamicWorkflowRunProgressPayload[] {
  const toolCallId = row.toolCallId === undefined ? {} : { toolCallId: row.toolCallId };
  // Starting point: with the same welding chain as live, the derived fields must be consistent—
  // Cold replay and live load are byte-for-byte identical; this is the contract of this module (test stub).
  // run-launched), no need to check journal again; runs before the upgrade don't have it, so the field is absent.
  const launched = stored.find((entry) => entry.event.type === "run-launched")?.event;
  const launchInputId =
    launched?.type === "run-launched" ? { launchInputId: launched.inputId } : {};
  // lineage indications and live source (launched from the entry point or read from the journal here, right here).
  const resumedFrom = row.resumedFrom === undefined ? {} : { resumedFrom: row.resumedFrom };
  // Sub-agent models and checkpoints **source**: the same `run-launched` event (zero) SQL; `dwf_run` has nothing above it.
  // live from the side launch The entrance or the same event read back the same standard line, so the load on both sides remains the same byte.
  const subagentModel =
    launched?.type === "run-launched" && launched.subagentModel !== undefined
      ? { subagentModel: launched.subagentModel }
      : {};
  const terminal = TERMINAL_RUN_STATUSES.has(row.status);
  const last = stored.at(-1);
  // Just replaced**The back**The conclusion: resume passed run In the middle of the life `run-settled`, That is true history,
  // immediately after that `run-started` He will turn it back running (reducer It has no meaning, it does not move it.
  const trailingSettle = terminal && last?.event.type === "run-settled" ? last : undefined;
  const replayable = trailingSettle === undefined ? stored : stored.slice(0, -1);
  const payloads = replayable.map((entry) =>
    toProgressPayload({
      event: entry.event,
      runId: row.runId,
      sequence: entry.sequence,
      ...toolCallId,
      ...launchInputId,
      ...resumedFrom,
      ...subagentModel,
      concurrencyCeiling,
    }),
  );
  if (!terminal) return payloads;
  const settled: RunEvent = {
    type: "run-settled",
    status: row.status,
    // stopped must be brought reason (When the storage is missing, the storage has been closed user); The rest of the state is not.
    ...(row.status === "stopped" ? { stopReason: row.stopReason ?? "user" } : {}),
    ...(row.status === "stopped" && row.supersededBy !== undefined
      ? { supersededBy: row.supersededBy }
      : {}),
    ...(row.failure === undefined ? {} : { error: row.failure }),
  };
  payloads.push(
    toProgressPayload({
      event: settled,
      runId: row.runId,
      // When replacing it, it is replaced sequence (The water and live (a) adding time after the last item.
      sequence: trailingSettle?.sequence ?? (last?.sequence ?? 0) + 1,
      ...toolCallId,
      ...launchInputId,
      ...resumedFrom,
      ...subagentModel,
      concurrencyCeiling,
    }),
  );
  return payloads;
}
