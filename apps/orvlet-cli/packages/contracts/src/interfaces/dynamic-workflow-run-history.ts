import type {
  DynamicWorkflowRunActor,
  DynamicWorkflowRunError,
  DynamicWorkflowRunLifecycleStatus,
  DynamicWorkflowRunLogEntry,
  DynamicWorkflowRunStopReason,
  DynamicWorkflowRunUsage,
} from "./dynamic-workflow-run-status.js";
import type { DynamicWorkflowRunArtifact } from "./dynamic-workflow-run-artifacts.js";
import type { DynamicWorkflowRunHealth, DynamicWorkflowRunPhaseView, DynamicWorkflowRunSubagentView } from "./dynamic-workflow-run-roster.port.js";
import type { DynamicWorkflowRunPendingQuestion } from "./dynamic-workflow-run-events.js";

export interface DynamicWorkflowRunListQuery {
  /**
   * The project key,**must fill**. Written value corresponds `dwf_run.cwd`(Write the original side and read the original side).
   * The port does not replace the caller to guess a default cwd: The tool is checked `context.workingDirectory`, The model is not entitled to cross-project scanning.
   */
  cwd: string;
  /** Returning the limit of the number,**must fill**. The system is an instrument ([1, 50]); Ports do not make unlimited shifts. */
  limit: number;
  /** Optional state subset. Absence is not filtering; an empty set means "match no state" (returns an empty list). */
  statuses?: readonly DynamicWorkflowRunLifecycleStatus[];
}

/**
 * List and details **the common side**. Tags, assignment mark and time
 * mark three must be field-by-field source on the two readings —
 * The same run Different names or attributes displayed in the lists and details, are the hardest to test and the most direct damage to confidence
 * So here is a shared base interface, not two field tables evolving each.
 */
export interface DynamicWorkflowRunSummary {
  runId: string;
  /**
   * Showing the label.**is cooked**: The side ( run service)by name → The script first → runId The order is good,
   * The consumer is not responsible for the use of raw materials ( name / scriptText)Give out the tool layer itself: the underchain
   * It is inspired when reading, and two tools each match will move, and scriptText It is one of the largest characters on the port
   * (The list shouldn’t be made to take the first line 50 The scripts move across the border).
   */
  label: string;
  /** Source of label:`"name"` = the name of the user;`"script"` = From the script (including runId and the bottom). */
  labelSource: "name" | "script";
  status: DynamicWorkflowRunLifecycleStatus;
  /** `status === "stopped"` Just present. */
  stopReason?: DynamicWorkflowRunStopReason;
  /** this run Which is modified run (`dwf_run.resumed_from`); No amendments are absent. */
  resumedFrom?: string;
  /** this run (which is replaced and replaced)`stopped(superseded)` The payment pocket; not replaced or absent. */
  supersededBy?: string;
  /** Is this what Ben session is? run the initiator ( journal of parent_session_id in the fate, or in this session registration). */
  ownedByThisSession: boolean;
  /**
   * "Ben Session cannot confirm that it is still alive.” journal Unfinished ∧ Unincorporated Session ∧ Not registered in this session. it may be a death process
   * The remains, and may also be with the process brother’s meeting flying
   * run — so this is **notes and not status rewrite**, never read
   * Execution of the orphanage is only the right of the orphans owning The session’s construction time. It’s only for real time.
   */
  possiblyInterrupted?: boolean;
  /** journal of `time_created` / `time_updated`(epoch ms). */
  createdAt: number;
  updatedAt: number;
}

/** One of the lists: joint + use. Intentionally light — none actors, no
 * nod count, no product preview. */
export interface DynamicWorkflowRunListItem extends DynamicWorkflowRunSummary {
  /** read straight `dwf_run.spent_tokens`(run grade token The only authority of use). */
  spentTokens: number;
}

/**
 * `listRuns` . Deliberately is an object, not a naked array: a page level field (e.g {@link truncated})It is pure addition
 * Change, and the naked number group can only change the shape as a whole.
 */
export interface DynamicWorkflowRunListResult {
  runs: DynamicWorkflowRunListItem[];
  /**
   * This project has more run Not in this page.**Only present in real time**.
   *
   * The judgment is “take more than one” (setting side by side) `limit + 1` After the query, no `length === limit`: The latter is
   * The number is exactly the same limit Time errors, and errors will allow the model to track a page of history that does not exist v4 The network
   * On the page of the event (`hasMore`)used once.
   */
  truncated?: boolean;
}
/** The Single run Details: Joint + Progress + The situation + Products in the final form / and failure. */
export interface DynamicWorkflowRunDetail extends DynamicWorkflowRunSummary {
  usage: DynamicWorkflowRunUsage;
  /**
   * this run Your own word, your own word {@link DynamicWorkflowRunSnapshot.maxConcurrency}: Less than the present
   * The roof is on the roof, but it does not enter
   * {@link DynamicWorkflowRunSummary} — list lines should not be extended
   * for a few set fields.
   */
  maxConcurrency?: number;
  /**
   * this run The sub-agent model, the word with {@link DynamicWorkflowRunSnapshot.subagentModel}: Only in time
   * present with `maxConcurrency` the same does not enter
   * {@link DynamicWorkflowRunSummary} — the list should not be one
   * Rarely set fields are enlarged.
   */
  subagentModel?: string;
  /**
   * this run The script documentation, meaning with {@link DynamicWorkflowRunSnapshot.scriptPath}: Only when the document is recorded
   * in present.`GetWorkflowRun` According to it `<amendable>` The next step is to say “edit this file on the site.”
   */
  scriptPath?: string;
  actors: DynamicWorkflowRunActor[];
  /** `log()` The event is scheduled in time ( sequence No = No = No log The event is a group of empty numbers. */
  logTail: DynamicWorkflowRunLogEntry[];
  /**
   * Stage table: declared phases in declaration order, followed by those "seen but not declared".
   *
   * **A run with no declared phase, or one that never entered any phase, has the whole field absent**—so "this run has no stages"
   * is not represented by sending an empty array, which would read as "the stage table is empty", a different statement.
   */
  phases?: DynamicWorkflowRunPhaseView[];
  /**
   * The list of flowers, according to actor The order (= the order of the creation).**Standing present**, a actor No of run is empty
   * Number of groups: and `phases` This is different, this run There are a few sub-agents” is always a answer to the question, and 0 That is the answer.
   *
   * with the parallel `actors` Deliberately not merge:`actors` A permanent identity card ( siteId / ordinal / name),
   * Consumers have taken it join; Everything here is**Photo when reading**, The same run Reading a second is different.
   */
  subagents: DynamicWorkflowRunSubagentView[];
  /** run The whole is still not moving (see) {@link DynamicWorkflowRunHealth}). Stay present. */
  health: DynamicWorkflowRunHealth;
  /**
   * The upper layer of the script returns the value,**The original value**(not serialized). Only completed of run only present;`undefined` Products
   * The entire field is absent.
   *
   * Why not sorted here: Model-oriented text projections have already been the only realization ( core of
   * `serializeWorkflowArtifact`, Complete the notification and TaskOutput The port will appear once again
   * "The same run the product is different in the notification and in this
   * tool.” — it is the category of losses to be eliminated.
   * The sequence remains core, The port is only responsible for sending the original value to the border.
   */
  result?: unknown;
  /** errored is present; stopped Just right provider / interrupted in present. code It is clear, not overlap. */
  error?: DynamicWorkflowRunError;
  /**
   * Stay in this moment run Up, wait for the main agent to answer upgrading questions.
   *
   * and {@link DynamicWorkflowRunSnapshot.pendingQuestions} **Source with project**(Read upgrades in the process
   * The stop table, all the fields are absent at zero), just changed a reading page: the fast-foot service background task tracker, this field service
   * `GetWorkflowRun` — and the latter is **the only model side**. This link
   * is not optional: upgrade notification
   * There are two known abandoning routes ( stale branch generation / shutdown), The search is the bottom of these two routes,`resolveQuestion` of `unknown_question` The document also clearly let the model come here qid.
   * Without it, the two promises will refer to a tool that nothing returns.
   */
  pendingQuestions?: readonly DynamicWorkflowRunPendingQuestion[];
  /**
   * The user artifacts of this run (all with voluntary status attached; journal-backed, and the source of
   * {@link DynamicWorkflowRunSnapshot.artifacts}). Based on this, `GetWorkflowRun` tells the model, "these have already been presented to the user as cards and can be cited by title."
   * The whole field is absent in the partial state.
   */
  artifacts?: readonly DynamicWorkflowRunArtifact[];
}

/** {@link DynamicWorkflowRunPort.resume} Causes of structural failure. */
export type DynamicWorkflowRunResumeErrorReason =
  /** journal There is no this run. */
  | "not_found"
  /** run It is not possible to recover ( completed or errored; only stopped can be recovered). */
  | "not_resumable"
  /** run was once AmendWorkflow Stop and replace: Living is the successor, re-reposing it is equal to doing the same thing twice. */
  | "superseded"
  /** same runId of run It is flying in this process. */
  | "already_running"
  /** Lack of records scriptText (The old before the field run), There is no running script. */
  | "script_missing"
  /** recorded scriptHash with the scriptText Repeated inconsistency (the record itself was re-written by external forces). */
  | "script_mismatch"
  /**
   * recorded scriptText in**current** facade Not to be subject to a type check ( facade Old after reconstruction run). Repeated by letter
   * It will only fail; the way out is the current way facade Write the script after going AmendWorkflow.`message` carrying a limit diagnosis.
   */
  | "compile_failed";

/**
 * resume Structured results: Failure reason rather than throw: Five reasons are all the callers expected business branches
 * (The error code rather than the error text to make the process judgment, house rule), throw Only left to the real link failure.
 */
export type DynamicWorkflowRunResumeResult =
  | { ok: true; runId: string; toolCallId?: string }
  | { ok: false; reason: DynamicWorkflowRunResumeErrorReason; message?: string };

/**
 * {@link DynamicWorkflowRunPort.listRunsForSession} of run The letter and the journal of
 * `dwf_run.status` together, but**It is intentionally declared here**: The port only carries JSON Form, engine wordboard once
 * entered contracts, Each port holding layer will be compiled depending on the internal type of the engine.
 */
export interface DynamicWorkflowRunSessionSummary {
  runId: string;
  /** Started run of CreateWorkflow The tool calls id (The tool card → Detailed page/Resume The link key; old run The absence. */
  toolCallId?: string;
  /**
   * Showing the label, the server read (`name` → The script first → runId, see bootstrap of
   * `resolveDynamicWorkflowRunLabel`). Option is for**Closed safety**: The old servant does not give this key
   * Read back to fall runId can be — list fewer than one label is degraded,
   * not a mistake.
   *
   * and `resumable` The same reason is focused on the server: two places each to the bottom, the same run in
   * `/dwf list` Different names will be displayed on the tool card.
   */
  label?: string;
  /**
   * Last updated time ( epoch A few seconds, from journal of `dwf_run.time_updated`). Optional to:
   * The old server is absent, the reading side does not show the time column. list ranking is still responsible for the storage layer (not recently updated before),
   * This field is only for display — do not read it, otherwise with the
   * server tie-break to move.
   */
  updatedAt?: number;
  status: "completed" | "errored" | "pending" | "running" | "stopped";
  /** `status === "stopped"` Just present. */
  stopReason?: DynamicWorkflowRunStopReason;
  /** this run Which is modified run; No amendments are absent. */
  resumedFrom?: string;
  /** this run Which amendment is stopped and replaced; not replaced is absent. */
  supersededBy?: string;
  /** errored / stopped(provider|interrupted) Structural failure code (`ProviderStop` / `Interrupted` …). */
  failureCode?: string;
  failureMessage?: string;
  /**
   * Is it possible to recover.**The service is resume The same word of the door is good**: UI If you put yourself status+failureCode
   * The two words are always untouched one day — the button is open but the
   * command is rejected.
   */
  resumable: boolean;
}
