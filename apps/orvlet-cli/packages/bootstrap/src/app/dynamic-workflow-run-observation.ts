// ============================================================
// Dynamic workflow run observation helpers (the read-only half of the run service body)
// ============================================================
// Quick reference/list of the detailed synthesis rules sourced from dynamic-workflow-run-service.ts: the service file carries the entry point and gate,
// This file contains the pure synthetic reading rule for "registry + journal →" (no I/O, no state).

import type { DwfRunListItem, DwfRunSessionListItem } from "@orvlet/adapters/storage";
import {
  boundDynamicWorkflowRunEventPayload,
  type DynamicWorkflowRunError,
  type DynamicWorkflowRunLogEntry,
  type DynamicWorkflowRunPendingQuestion,
  type DynamicWorkflowRunSessionSummary,
  type DynamicWorkflowRunSnapshot,
  type DynamicWorkflowRunStopReason,
  type DynamicWorkflowRunSummary,
} from "@orvlet/contracts";
import type {
  JournalStorePort,
  NodeRecord,
  RunRecord,
  RunSettlement,
  RunStatus,
  RunStopReason,
  StoredEvent,
  WorkflowErrorCode,
  WorkflowErrorJson,
} from "@orvlet/dynamic-workflow";
import { artifactsOf } from "./dynamic-workflow-run-artifact-projection.js";
import { readRunScriptPath, readRunSubagentModel } from "./dynamic-workflow-run-launch-anchor.js";
import { resolveDynamicWorkflowRunLabel } from "./dynamic-workflow-run-label.js";
import { lineageFields, supersededByOf } from "./dynamic-workflow-run-lineage.js";

/**
 * Coexists with dynamic-workflow-run-artifact-projection.ts (this file hits the oxlint 400-line limit).
 * It does not change the four import call sites: they look for the "observation side", and this split is a result of the line limit,
 * not a change in boundaries—if you merge it into a single module, git blame will only point to an unrelated commit.
 */
export { artifactsOf };

/** Registry entry: one in-flight or recently settled run. */
export interface RunRegistryEntry {
  controller: AbortController;
  startedAt: Date;
  toolCallId?: string;
  parentSessionId?: string;
  /**
   * Three in-memory caches captured at submit time, used only for the **submit → createRun window**: at that moment
   * journal has not been written yet, and the UI must be able to look up this run filtered by project (cwd) and label (name /
   * Once the script appears, journal is the authority for these three, and the memory caches are no longer read.
   */
  cwd: string;
  name?: string;
  scriptText: string;
  /**
   * This run's effective concurrency cap (`dwf_run.caps_max_concurrency` in-memory copy; same gap argument).
   * For submit/amend values, **resume does not fall back**—the resume path uses the caps recorded in journal, and has for a long time.
   */
  maxConcurrency?: number;
  /**
   * This run's sub-agent model (the serialized `providerId/modelId[$reasoningLevel]` carried in the
   * `run-launched` event, as an in-memory copy).
   * Same gap argument: `AmendWorkflow`'s resolveInput reads "what to do" and modifies a just-started run
   * right as submit → engine records the event.
   *
   * **Three construction rules are worth noting**: submit/amend use the entry just written; resume reads the event copy.
   * The constructed value is written for the run's whole life, and the rest of this run's life is unchanged, so the copy and the event cannot be split—there is only one read rule left:
   * Read an entry. Only cold lines (no entry in this process) use clean events. When absent, the sub-agent runs on the session model.
   */
  subagentModel?: string;
  /**
   * This run's script file (in-memory copy of the absolute path in the `run-launched` event) follows the same rules as {@link subagentModel}:
   * the same three construction rules (submit/amend use the entry already written; resume reads the event copy;
   * the constructed value is fixed for the run's whole life, and the rest of its life is unchanged, so the copy and the event cannot cross runs undocumented.
   */
  scriptPath?: string;
  /** Modified run's predecessor (`dwf_run.resumed_from` in-memory copy; journal is the only place to read it before it appears). */
  resumedFrom?: string;
  /**
   * This run's usage baseline (`spentTokens` after predecessor settlement). Same gap argument: the first two pages of the layout can only be read from the journal, and a modified
   * just-started run falls into those small tasks. **Only the amend path is worthwhile**: all new submits start from a zero account,
   * and the resume path already exists.
   */
  inheritedTokens?: number;
  /** The settlement promise; waitForTask waits on it. The fire-and-forget chain hangs here. */
  settlement: Promise<RunSettlement>;
  /** The final status of the run (product/error) is recorded in journal only here; the script returns no value. */
  terminal?: RunSettlement;
  completedAt?: Date;
  /**
   * I’ve written this article once.” journal It is the outdated log (see) {@link synthesizeRunStatus} of
   * The tracker is rotating once in a second, not remembering that mark will be the same one in a second warn.
   */
  foreignTerminalLogged?: true;
}

/**
 * run The final set (not included) pending / running).
 * This is “What is the end”**The only authority**: journal on the side SQL Only make index friendly pre-section, to compile before this collection
 * Once again, so that only this place will be changed when a new non-terminal state is added in the future.
 */
export const TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set<RunStatus>([
  "completed",
  "errored",
  "stopped",
]);

/**
 * A snapshot synthesized from the journal record + live registration; when both are absent, reads return undefined (the upper level lost it).
 *
 * `pendingQuestions` is projected from the caller's **in-memory** upgraded snapshot (this file does no I/O,
 * holds no state). An empty array means "no questions are answered right now"; the entire field is absent — no empty arrays.
 *
 * `concurrencyCeiling` is likewise supplied by the caller (reading it would probe the process core count = I/O): when absent, it means "this is not a ceiling".
 * `maxConcurrency` never emits the whole field — see {@link runConcurrencyField}.
 */
export function snapshotOf(
  taskId: string,
  runs: Map<string, RunRegistryEntry>,
  journal: JournalStorePort,
  pendingQuestions: readonly DynamicWorkflowRunPendingQuestion[] = [],
  concurrencyCeiling?: number,
): DynamicWorkflowRunSnapshot | undefined {
  const entry = runs.get(taskId);
  const record = journal.getRun(taskId);
  if (entry === undefined && record === undefined) return undefined;

  // The only realization of state synthesis (see {@link synthesizeRunStatus}). There is no wordboard pending,
  // So in the last step of climbing: runStatusToTaskStatus the pending and
  // running reported together running —
  // This is exactly"In the registration it is running"There is a lack of action, just submit of run The first query was judged lost).
  const status: DynamicWorkflowRunSnapshot["status"] = runStatusToTaskStatus(
    synthesizeRunStatus(entry, record?.status),
  );

  // The nodes are cleaned**once**, reports and artifacts Shared (both are only in the final number, see their own notes).
  // respectively listNodes Just put one 256 The Node run The full code is done twice.
  const nodes = status === "running" ? undefined : journal.listNodes(taskId);

  // The true final word + Stop the cause + Structured failure: fast based class
  // `status` It is the general word for the background task tracker ( stopped broken cancelled, errored broken failed), Notification
  // To say the truth only read these three fields. the finality does not take before (not yet the finality can be said).
  const runStatus = synthesizeRunStatus(entry, record?.status);
  const terminal = TERMINAL_RUN_STATUSES.has(runStatus);
  const stopReason = terminal ? stopReasonOf(entry, record) : undefined;
  const failure = terminal ? terminalErrorField(runStatus, entry, record).error : undefined;
  const error = failure?.message;
  // It belongs to: AmendWorkflow of
  // resolveInput Read “Is this meeting? run"; lineage The two ends are seen lineageFields.
  const parentSessionId = entry?.parentSessionId ?? record?.parentSessionId;

  return {
    runId: taskId,
    taskId,
    startedAt: entry?.startedAt ?? new Date(0),
    status,
    ...(terminal ? { runStatus } : {}),
    ...(stopReason === undefined ? {} : { stopReason }),
    ...(parentSessionId === undefined ? {} : { parentSessionId }),
    ...lineageFields(entry?.resumedFrom ?? record?.resumedFrom, supersededByOf(entry, record)),
    // Memory copies are priority journal, Similar to each gap field above: submit → createRun In those small tasks
    // It does not exist, and AmendWorkflow of resolveInput I would read this quick picture at that time.
    ...runConcurrencyField(
      entry?.maxConcurrency ?? record?.caps.maxConcurrency,
      concurrencyCeiling,
    ),
    // The subagent model:**Read the article**(Three routes of construction are worthwhile RunRegistryEntry.subagentModel),
    // Only cold — no article in this process — it’s only one thing to scan
    // the head of the event (eight-party scan, not the whole) journal).
    // It does not bring together the “value is not worth mentioning” judgment: it exists only in the user’s outstanding setting, the presence itself is all
    // Information. Runs on the session model when absent.
    ...runSubagentModelField(
      entry === undefined ? readRunSubagentModel(journal, taskId) : entry.subagentModel,
    ),
    // Screenshots: Similar to the sub-agent model by line (there are articles that read the article, only a cold line can scrape the head of the event),
    // The final notification says the next step is "edit the file on the site", so the snapshot must carry it.
    ...runScriptPathField(
      entry === undefined ? readRunScriptPath(journal, taskId) : entry.scriptPath,
    ),
    ...(failure === undefined ? {} : { failure }),
    ...(entry?.completedAt === undefined ? {} : { completedAt: entry.completedAt }),
    ...(error === undefined ? {} : { error }),
    // The entire field is absent (and reports Read the whole page, let the whole page pending The area disappears, not rendering the empty.
    ...(pendingQuestions.length === 0 ? {} : { pendingQuestions }),
    ...reportsOf(nodes),
    // Product of the user.⚠ with neighbors `output`
    // (`entry.terminal.artifact` = The scripture’s top layer returns the value, the engine inside also calls artifact)is**Two different things**:
    // Here is the script `artifact.*` Published to the user viewed output, where the return value to the model viewed.
    ...(nodes === undefined ? {} : artifactsOf(taskId, journal, nodes)),
    ...(entry?.terminal?.status === "completed"
      ? { output: entry.terminal.artifact }
      : // The registration of this process is empty after re-start, the product is only from journal The recording ( journal to do
        // result_json). Memory is priority in the previous one — it is the
        // original value that the process has just received from the engine.
        record?.status === "completed" && record.result !== undefined
        ? { output: record.result }
        : {}),
  };
}

/**
 * The two reads (`getTask` snapshot and `getRunDetail` detail) on `maxConcurrency`
 *
 * **Emitted only when below the current ceiling**: a run at the ceiling must not report it — that is the default behaviour, and each read that takes
 * a number equal to the default only lets the model read "no limit" as "a limit is set".
 * The whole field is never emitted: with no judgment, the number is a guess.
 *
 * Achieved in one place so both reads share it: if each of the two judged on its own, "equal to the ceiling is not counted present" would soon diverge on the next change.
 */
export function runConcurrencyField(
  applied: number | undefined,
  ceiling: number | undefined,
): { maxConcurrency?: number } {
  if (applied === undefined || ceiling === undefined || applied >= ceiling) return {};
  return { maxConcurrency: applied };
}

/**
 * The two reads (`getTask` snapshot and `getRunDetail` detail) on `subagentModel`
 *
 * There is only one rule: **set means present**. Unlike {@link runConcurrencyField}, there is no comparable default value —
 * "running on the session model" is not a string that may be written in this field, but filling in the current session model would let the reader treat "not set"
 * as "set, and the same as the session model" — the two mean something different in each of the three amend paths.
 *
 * Achieved in one place so both reads share it, and so the same argument is shared.
 */
export function runSubagentModelField(subagentModel: string | undefined): {
  subagentModel?: string;
} {
  return subagentModel === undefined ? {} : { subagentModel };
}

/**
 * Two readings on the face `scriptPath`. The rules and
 * {@link runSubagentModelField} the same letter: **remember to be present**,
 * there is no comparable value — "This is run no
 * Screenshots file is not a path that can be written into this field, and filling a guessed path will allow the model to edit one with the book run
 * No related documents. one place is made for two readings.
 */
export function runScriptPathField(scriptPath: string | undefined): { scriptPath?: string } {
  return scriptPath === undefined ? {} : { scriptPath };
}

/**
 * Finally on the picture `reports`: journal by R `kind = "report"` The line of the nodes (one time in writing, constant) `completed`,
 * Reported item Just in `result` In order to enter the order = Reporting in order.
 *
 * Why from journal Read instead of reading:`workflowRuns.reports` There is a border memory-only Showing face
 * (Cold recovery is empty after), and these lines are those articles**Permanent House**. The completion of the notification is failed / cancelled on
 * carrying the products — one is dead 12 one ask on run still finished 11
 * one ask it is the life, it is the return
 * `report` reasons for existence — it must be a permanent part of it.
 *
 * only when**The final**to read:`getTask` It will be repeatedly traced by the back tracker, and `listNodes` A full-fledged (one of
 * 256 The nodes run Each query is to be disclosed 256 The only consumer is the final notification and final notification TaskOutput,
 * Reading it during the flight has no reader, only the cost. This judgment
 * is now performed by the caller — `nodes` the absence is “flying, don’t
 * read.”
 * Make the same scan at the same time {@link artifactsOf}.
 */
function reportsOf(nodes: readonly NodeRecord[] | undefined): { reports?: readonly unknown[] } {
  if (nodes === undefined) return {};
  const items = nodes.filter((node) => node.kind === "report").map((node) => node.result);
  // The entire field is absent: the notification end according to this `<reports>` Disappear and no vacation.
  return items.length === 0 ? {} : { reports: items };
}

/**
 * **The only realization of the state truth synthesis**, Priority of four categories:
 *   The end of memory > The work ( journal The state is accepted only in non-final times)> journal state > "In the register but not yet.”
 *
 * While the process engine is still alive, journal The final line may come from another instance of orphans, which cannot end local tracking accordingly.
 * When local terminals have been settled, the priority is to use memory terminals; the second line processes unregulated living items, ignores the external terminals and awaits the engine settlement,
 * Avoid to notify the model in advance and to drop the actual achievement after the task is completed.
 *
 * Three read pages (fast photos, lists, details) share it journal of {@link RunStatus} Words and not
 * Photo: the most detailed — `pending` (it has been submitted, the engine
 * has not yet been built) in the interior province is the model
 * understandable difference, and
 * Get it in the picture `running` It is only a wordboard limit ({@link runStatusToTaskStatus} Responsible for the crossing).
 * On the other hand (for the first time to replace and then to refund) you have to guess down"This is running What kind of it is".
 */
function synthesizeRunStatus(
  entry: RunRegistryEntry | undefined,
  journalStatus: RunStatus | undefined,
): RunStatus {
  // Memory Final Priority: This process has just received the calculation from the engine’s hand, than journal Update (maybe not yet written)
  if (entry?.terminal !== undefined) return terminalRunStatus(entry.terminal);
  // Go to here `entry !== undefined` “The service that is held run": The final line may only be external written,
  // It is not the case, it is the case, and it is not the end of the course.
  // (pending / running) as usual — it was written by the engine itself.
  // Intended to stop the end:`journalStatus` The gap of absence is still down `pending`(That is more detailed,
  // And the internal area considers it as a model to understand the difference).
  if (
    entry !== undefined &&
    journalStatus !== undefined &&
    TERMINAL_RUN_STATUSES.has(journalStatus)
  ) {
    return "running";
  }
  if (journalStatus !== undefined) return journalStatus;
  // The registration is, journal No of: submit → createRun The microscopic task.`pending` This moment**The only honesty**of
  // state — run it has been accepted, but the engine has not fallen any
  // line yet.
  return "pending";
}

function terminalRunStatus(settlement: RunSettlement): RunStatus {
  switch (settlement.status) {
    case "completed":
      return "completed";
    case "stopped":
      return "stopped";
    default:
      return "errored";
  }
}

/**
 * The logic end → General word of the background task tracker. tracker (with bash / subagent Unknown (not known)
 * stopped / errored: stopped broken `cancelled`, errored broken `failed`; The real word is instantly
 * `runStatus` / `stopReason` otherwise revealed.
 */
function runStatusToTaskStatus(status: RunStatus): DynamicWorkflowRunSnapshot["status"] {
  switch (status) {
    case "completed":
      return "completed";
    case "errored":
      return "failed";
    case "stopped":
      return "cancelled";
    // pending / running They are still running.
    default:
      return "running";
  }
}

/**
 * The reason for the stop: the memory terminal priority (the process has just received the calculation from the engine’s hand), and the following: journal Just right stopped It is meaningful;
 * The remaining state returns undefined.
 *
 * and {@link synthesizeRunStatus} The same priority:**There is no cause to stop**. It is written one, only one
 * It is written outside, and three pages must give the same answer — the
 * state says “in running”
 * The reason, however, is that “it was interrupted” and it’s harder to find than both are wrong.
 */
function stopReasonOf(
  entry: RunRegistryEntry | undefined,
  record: { status?: RunStatus; stopReason?: RunStopReason } | undefined,
): DynamicWorkflowRunStopReason | undefined {
  if (entry?.terminal !== undefined) {
    return entry.terminal.status === "stopped" ? entry.terminal.reason : undefined;
  }
  if (entry !== undefined) return undefined;
  if (record?.status === "stopped") return record.stopReason ?? "user";
  return undefined;
}

/**
 * journal The (+ Optional memory items)→ The list and the details of the list.
 *
 * Time to stick**read straight journal to**, deliberately turned around {@link snapshotOf} of `new Date(0)` In: Memory Articles
 * The starting time after the expulsion is false, and the time inside is the model to be judged"How long ago"The basis.
 */
export function journalRunSummary(
  row: DwfRunListItem,
  entry: RunRegistryEntry | undefined,
  ownerSessionId: string,
): DynamicWorkflowRunSummary {
  const ownedByThisSession = entry !== undefined || row.parentSessionId === ownerSessionId;
  // The reading is **the journal's** status, not a synthesized one: it means "the journal says it is not over yet", so this session
  // I can’t confirm that the two branches must be equal — not in this
  // session, not in the registration, no memory terminal can be covered
  // journal — this statement is written in order to add a new source of
  // truth in the future.)
  const possiblyInterrupted = !TERMINAL_RUN_STATUSES.has(row.status) && !ownedByThisSession;
  const stopReason = stopReasonOf(entry, row);
  return {
    runId: row.runId,
    ...resolveDynamicWorkflowRunLabel({
      runId: row.runId,
      ...(row.name === undefined ? {} : { name: row.name }),
      ...(row.scriptText === undefined ? {} : { scriptText: row.scriptText }),
    }),
    status: synthesizeRunStatus(entry, row.status),
    ...(stopReason === undefined ? {} : { stopReason }),
    ...lineageFields(entry?.resumedFrom ?? row.resumedFrom, supersededByOf(entry, row)),
    ownedByThisSession,
    // Only in real time: the absence of reading “No this doubt”, and `false` It will allow each line to have a noise field.
    ...(possiblyInterrupted ? { possiblyInterrupted: true } : {}),
    createdAt: row.timeCreated,
    updatedAt: row.timeUpdated,
  };
}

/**
 * Only for memory purposes run (submit → createRun The Microscope)→ the joint side.
 *
 * It is permanent (it is in the register of this session), so it never takes it `possiblyInterrupted`. Time to get out
 * time of registration — this is not a guess, but this run the real time
 * of delivery (journal when the line falls, it is written the same
 * millisecond
 * of `Date.now()`).
 */
export function registryRunSummary(
  runId: string,
  entry: RunRegistryEntry,
): DynamicWorkflowRunSummary {
  return {
    runId,
    ...resolveDynamicWorkflowRunLabel({
      runId,
      ...(entry.name === undefined ? {} : { name: entry.name }),
      scriptText: entry.scriptText,
    }),
    status: synthesizeRunStatus(entry, undefined),
    ...(entry.terminal?.status === "stopped" ? { stopReason: entry.terminal.reason } : {}),
    ...lineageFields(entry.resumedFrom, supersededByOf(entry, undefined)),
    ownedByThisSession: true,
    createdAt: entry.startedAt.getTime(),
    updatedAt: (entry.completedAt ?? entry.startedAt).getTime(),
  };
}

/**
 * completed of run bringing the product, and `undefined` Products = **The entire field is absent**(The completion of the notification).
 *
 * Priority with {@link snapshotOf}: The end of memory artifact This process was just taken from the engine**The original value**,
 * journal of result_json It passed once JSON Return to the form; the item is removed only after the latter.
 * Value itself **hand it over as it is, not sequenced** — the text
 * projected to the model core the only thing that is done is the port once
 * again
 * “The same product looks different in the notification and in the tool.”
 */
export function terminalResultField(
  status: RunStatus,
  entry: RunRegistryEntry | undefined,
  row?: { result?: unknown },
): { result?: unknown } {
  if (status !== "completed") return {};
  if (entry?.terminal?.status === "completed" && entry.terminal.artifact !== undefined) {
    return { result: entry.terminal.artifact };
  }
  // `result: null` It is a legal product`ask<T | null>` It will return it), so the judgment is `!== undefined`
  // Not true value — the decoding side is also only in Leaf NULL it was
  // time to write this key.
  return row?.result === undefined ? {} : { result: row.result };
}

/**
 * errored The band fails; stopped Just right provider / interrupted with ( user / model There is no failure to stop.)
 * journal of `failure_json` is**Authority**: It is structured code, `Interrupted`(The process is dead,
 * `ProviderStop` (modeling side certainty errors) and `DriverError`
 * (screenshots fail) so can be distinguished by the model — therefore
 * It is revealed here code, Never overlap into a general failure;`ProviderStop` The structure is clearly revealed.
 */
export function terminalErrorField(
  status: RunStatus,
  entry: RunRegistryEntry | undefined,
  row?: { failure?: WorkflowErrorJson },
): { error?: DynamicWorkflowRunError } {
  if (status !== "errored" && status !== "stopped") return {};
  // Memory Terminal Priority: This process is just received from the engine’s hand of the settlement bands of original value ( ProviderStop It is clear, journal Yes is
  // It is one time JSON Return to the form; the item is removed only after the latter.
  const memoryError =
    entry?.terminal?.status === "errored"
      ? entry.terminal.error
      : entry?.terminal?.status === "stopped"
        ? entry.terminal.error
        : undefined;
  if (memoryError !== undefined) {
    // The path failed before the engine is built (the subprocesses cannot spawn, In the registration is a packed
    // Normal Error — it may not be operated code. Return to DriverError
    // instead of creating a new code: that path fails
    // It is actually from the drive layer outside of the engine.
    const code = typeof memoryError.code === "string" ? memoryError.code : "DriverError";
    const providerStop = (memoryError as { providerStop?: WorkflowErrorJson["providerStop"] })
      .providerStop;
    return {
      error: {
        code,
        message: memoryError.message,
        ...(providerStop === undefined ? {} : { providerStop }),
      },
    };
  }
  if (row?.failure !== undefined) {
    return {
      error: {
        code: row.failure.code,
        message: row.failure.message,
        ...(row.failure.providerStop === undefined
          ? {}
          : { providerStop: row.failure.providerStop }),
      },
    };
  }
  return {};
}

/**
 * one one journal in `log` event → The port logTail The item.
 *
 * News by {@link boundDynamicWorkflowRunEventPayload} There’s a boundaries, not myself slice: The line limit
 * (2048)The cutting rule of security with the agent item has been written once on the same side of the port, and the second copy will be broken down at a certain time of switching.
 * The query has been `type='log'` filter down, so not log the event may
 * only come from the transition — I give the empty news, not
 * Destroy the whole detail.
 */
export function toLogTailEntry(stored: StoredEvent): DynamicWorkflowRunLogEntry {
  const message = stored.event.type === "log" ? stored.event.message : "";
  const { payload } = boundDynamicWorkflowRunEventPayload({ message });
  return {
    sequence: stored.sequence,
    message: typeof payload.message === "string" ? payload.message : "",
    // It was the time of the crossing; there was no old journal The absence (reading side does not give this age).
    ...(stored.timeCreated === undefined ? {} : { at: stored.timeCreated }),
  };
}

/** Requirements, but respect for callers signal (Waiting to be interrupted is not the same run was cancelled). */
export async function settleOrAbort(
  settlement: Promise<unknown>,
  signal?: AbortSignal,
): Promise<void> {
  if (signal === undefined) {
    await settlement;
    return;
  }
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const onAbort = (): void => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
    void settlement.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
    );
  });
}

/**
 * The orphan shrinking is written in failure code (host-class members, the engine itself never produced) `stopped(interrupted)` Together with the box:
 * status + stopReason It has been described as “the death process is interrupted”, this code It is the second proof of the same fact (the old only it).
 */
export const INTERRUPTED_FAILURE_CODE: WorkflowErrorCode = "Interrupted";

/**
 * resume The only word of the door:**stopped can be recovered**,
 * Except for `superseded` — its unfinished work has been inherited, and
 * replaying is equal to doing the same thing twice in relation to the
 * workspace that is being changed;
 * errored / completed not to. {@link DynamicWorkflowRunSessionSummary.resumable}
 * with the same —
 * UI If you put yourself status The two words are always unconformed one day: the button is lighting but the command is rejected.
 */
export function isResumableRecord(record: Pick<RunRecord, "status" | "stopReason">): boolean {
  return isResumableSettlement(record.status, record.stopReason);
}

/**
 * The form of the same term “successful facts”:`run-settled` on the load `resumable` It is counted ( live by
 * toProgressPayload According to the engine incident, the cold return by supplementation is calculated journal and the accounting, reducer Only transportation.
 */
export function isResumableSettlement(status: RunStatus, stopReason?: RunStopReason): boolean {
  return status === "stopped" && stopReason !== "superseded";
}

/**
 * A meeting → The session is summarized. All three things are meant to be the same:
 *   - `resumable` using resume The same word on the door ({@link isResumableRecord});
 *   - `label` in the two lines of reading ({@link resolveDynamicWorkflowRunLabel})
 *     — the face up
 *     Same one, the same one run will be `/dwf list` Show different names on the tool card;
 *   - `updatedAt` read straight journal to do `timeUpdated`(`RunRecord` It is not a time, and it is a time to enter).
 */
export function toSessionSummary(
  row: DwfRunSessionListItem,
  entry?: RunRegistryEntry,
): DynamicWorkflowRunSessionSummary {
  const { label } = resolveDynamicWorkflowRunLabel({
    runId: row.runId,
    ...(row.name === undefined ? {} : { name: row.name }),
    ...(row.scriptText === undefined ? {} : { scriptText: row.scriptText }),
  });
  // Article 4 is the same priority ({@link synthesizeRunStatus}): The final line of the life is outdoors written,
  // states report `running`, while stop and failure causes are not emitted. Without this, the session list would show a session that has been "stopped" on its own.
  // run, and quickly / List of / The three details say it is running.
  const status = synthesizeRunStatus(entry, row.status);
  const stopReason = stopReasonOf(entry, row);
  const live = entry !== undefined && entry.terminal === undefined;
  return {
    runId: row.runId,
    ...(row.toolCallId === undefined ? {} : { toolCallId: row.toolCallId }),
    label,
    updatedAt: row.timeUpdated,
    status,
    ...(stopReason === undefined ? {} : { stopReason }),
    ...lineageFields(row.resumedFrom, supersededByOf(entry, row)),
    ...(live || row.failure?.code === undefined ? {} : { failureCode: row.failure.code }),
    ...(live || row.failure?.message === undefined ? {} : { failureMessage: row.failure.message }),
    resumable: isResumableSettlement(status, stopReason),
  };
}
