import type {
  DynamicWorkflowResolveQuestionResult,
  DynamicWorkflowRunEvent,
  DynamicWorkflowRunEventPage,
  DynamicWorkflowRunWaitOptions,
} from "./dynamic-workflow-run-events.js";
import type {
  DynamicWorkflowRunAmendRequest,
  DynamicWorkflowRunAmendResult,
  DynamicWorkflowRunCancelInitiator,
  DynamicWorkflowRunResumeOptions,
  DynamicWorkflowRunSubmitOptions,
  DynamicWorkflowRunSubmitRequest,
  DynamicWorkflowRunSubmitResult,
} from "./dynamic-workflow-run-submission.js";
import type {
  DynamicWorkflowRunArtifact,
  DynamicWorkflowRunArtifactBytes,
  DynamicWorkflowRunArtifactItem,
  DynamicWorkflowRunArtifactItemPage,
  DynamicWorkflowRunWorkspaceNode,
  DynamicWorkflowRunWorkspaceNodeResult,
  DynamicWorkflowRunWorkspaceNodeResultQuery,
} from "./dynamic-workflow-run-artifacts.js";
import type {
  DynamicWorkflowRunDetail,
  DynamicWorkflowRunListQuery,
  DynamicWorkflowRunListResult,
  DynamicWorkflowRunResumeResult,
  DynamicWorkflowRunSessionSummary,
} from "./dynamic-workflow-run-history.js";
import type { DynamicWorkflowRunProgressPayload } from "../events/session.events.js";
import type { DynamicWorkflowRunSnapshot } from "./dynamic-workflow-run-snapshot.js";

/**
 * workflow run The port and legacy {@link import("./workflow.port.js").WorkflowPort} Not in place
 * Combination: The Last Service `Workflow` The tools and `workflow_*` The old table, sharing a port is equal to the interface layer
 * "Independent from existing workflow The mechanism of this border is re-connected.
 *
 * No exclusive cancellation RPC: Details page button with the backboard stop sharing existing v4 `cancelBackgroundWork`
 * Command, it fell here {@link cancel}(runId ≡ workId).
 */
export interface DynamicWorkflowRunPort {
  /** Compilate once and start the engine; return runId (that is backgroundTaskId). */
  submit(
    request: DynamicWorkflowRunSubmitRequest,
    options?: DynamicWorkflowRunSubmitOptions,
  ): Promise<DynamicWorkflowRunSubmitResult>;
  /**
   * Modified one run: Pre-examination drive → The new id → Flight in front of the `{ superseded: newRunId }` Cancel and wait for it to be settled
   * → Previously driven into cache → Starting a new run (see {@link DynamicWorkflowRunAmendRequest}). Pre-examination was rejected
   * Structural failure and**Nothing is moving**. The old host may not have this method (optional member): the tool layer is set to percentage by capacity detection
   * "Ben session does not support the revision.”
   */
  amend?(
    request: DynamicWorkflowRunAmendRequest,
    options?: DynamicWorkflowRunSubmitOptions,
  ): Promise<DynamicWorkflowRunAmendResult>;
  /**
   * run the ceiling on its own concurrency bound (`max(1, min(16, availableParallelism() − 2))`, One value for each process). synchronized, no side effects.
   *
   * Two readers of the tool layer:`CreateWorkflow` / `AmendWorkflow` of `resolveInput` Give the model
   * `max_concurrency` Turn to the bottom of it (confirm that the window must be displayed as the value that will enter into force),`GetWorkflowRun` According to the decision
   * a run The top is worth mentioning.**Selected Members**(The consumer `typeof` The port: Port stub No need to run for it,
   * In absentia, the tool layer is not punctured, it is transmitted down as it is (the port is able to do it again).
   */
  concurrencyCeiling?(): number;
  getTask(taskId: string): Promise<DynamicWorkflowRunSnapshot | undefined>;
  waitForTask(
    taskId: string,
    options?: DynamicWorkflowRunWaitOptions,
  ): Promise<DynamicWorkflowRunSnapshot | undefined>;
  /**
   * Stop one run: Stop the flight ask and kill the child process, run The settlement `stopped(initiator)`.`initiator`
   * Lack of province `user`; the main agent through TaskStop The stop `model`(The reason that has since been deposited, is no longer only living in the background task register); amend The path `{ superseded: newRunId }`.
   * Unknown runId return false.
   */
  cancel(runId: string, initiator?: DynamicWorkflowRunCancelInitiator): Promise<boolean>;
  /** by cursor Crossing the record of events; Crossing boundaries cursor Returning the empty page instead of reporting errors. */
  listEvents(
    runId: string,
    options: DynamicWorkflowRunEventPage,
  ): Promise<DynamicWorkflowRunEvent[]>;
  /**
   * According to the project ( cwd)The summit run, Last updated before. service `ListWorkflowRuns` The tool.
   *
   * **Selected Members**, Photo {@link cancel} Previous Post: Consumer `typeof` Examination: The realization is only in journal
   * It is provided by the local port, the existing port stub And you don’t have to go with everyone for a read-only list
   * "Port absence and method absence to the same business failure — it
   * is the same thing for the model (this meeting does not have this
   * ability).
   */
  listRuns?(query: DynamicWorkflowRunListQuery): Promise<DynamicWorkflowRunListResult>;
  /**
   * The Single run The progress (the progress summary) + Products / The failure of service `GetWorkflowRun` Unknown tools runId return
   * `undefined` (the consumer is one `run_not_found`), **not to do
   * wait/block the language** — waiting is
   * {@link waitForTask} The job, here is the immediate photo. the reason for the elected member {@link listRuns}.
   */
  getRunDetail?(runId: string): Promise<DynamicWorkflowRunDetail | undefined>;
  /**
   * run Archive for the original script (`dwf_run.script_text`, resume Replacing the same byte), by byte, do not do any processing.
   * `AmendWorkflow` Two places to read it: When missing the script, fill the front drive script back in
   * entering, and `path` modified `script_unchanged` pre-examination —
   * It must be more than a byte than a hash, the tool side read the content of the file, not the compilation of the product. GUI"“Go the same way to read.”
   *
   * Read alone, not one {@link DynamicWorkflowRunSnapshot} The field: the quick image is repeatedly quoted by the back tracker, and
   * The script is the largest string on the port ({@link DynamicWorkflowRunSummary.label} The same reason). unknown run
   * “No script in the record” (the old before the record) run) all back
   * `undefined` — the fact is the same for the calling party: there is no
   * follow-up
   * Script. Read-only, not to see if the service is off.**Selected Members**(The consumer `typeof` The reason, the reason {@link listRuns}:
   * The absence of the scripts in the repair failed,`script_unchanged` Pre-examination is jumped (it is the network, not the door).
   */
  getScript?(runId: string): Promise<string | undefined>;
  /**
   * Resume a run that was cancelled or interrupted by process death: resume the engine branch on the same runId, replaying the journal's
   * short path and re-sending unfinished nodes. The gate on the completion side: only runs with a `cancelled` or `failed` failure code,
   * or `Interrupted`, can be resumed.
   *
   * **Optional member**, like the `typeof` check consumers do before calling {@link listEvents}:
   * the port stub need not resume every run; for the consumer, "port absent" and "method absent" are the same business failure.
   */
  resume?(runId: string, options?: DynamicWorkflowRunResumeOptions): Promise<DynamicWorkflowRunResumeResult>;
  /**
   * The summit**The servant’s meeting**Under the name run Recently updated before, journal-backed). UI post-restart discovery interface:
   * `workflowRuns` Projects through the process are not alive, tool cards join and Resume The availability of the button can only be restored from here.
   * I’m not taking it parentSessionId parameter — service instance is
   * constructed by parent session (per-app), let the calling party
   * communicate arbitrarily
   * Meeting is equal to opening a cross-session reading hole {@link resume}.
   */
  listRunsForSession?(limit?: number): Promise<DynamicWorkflowRunSessionSummary[]>;
  /**
   * Cold back: take**The servant’s meeting**The name, the process
   * Not running run from journal return to progressing incident load —
   * and live when `onRunEvent` it is delivered **the same**
   * Load, the same welding chain, cooling feed them as a memory event to the same reducer, `workflowRuns` Projects therefore
   * It is consistent before reboot.
   *
   *   - Upper world and project elimination (not recently updated) 8 The oldest, the oldest run before it;
   *   - `excludeRunIds`: There was an incident in the memory of the caller run (This process has run / while running) do not replay;
   *   - It is final and there is no event `run-settled` of run (The process after the death of the orphan is rewrite
   *     **The memory**synthesized settle Carrying ( carrying ) status / failure / resumable), Never write in journal.
   *
   * The reason for the eligible members {@link listRunsForSession}: memory journal No lifts, no returns.
   */
  replayProgressForSession?(input: {
    excludeRunIds: ReadonlySet<string>;
  }): Promise<DynamicWorkflowRunProgressPayload[]>;
  /**
   * Answer a question that an actor escalated to blocking. Served by
   * the `ResolveWorkflowQuestion` tool.
   *
   * It takes only one opaque token rather than `(runId, qid)`: qid is unique only within a single run; across runs, the combination
   * would only breed mistakes if the model matched it itself. The answer is the result of the actor's `escalate` tool call at that time;
   * the actor's turn continues; the run's state does not change (the escalation is inside the slow ask tool call,
   * not a run lifecycle event).
   *
   * **Optional member**, like the `typeof` check consumers do with the {@link resume} port: the port stub need not
   * answer every run; for the consumer, "port absent" and "method absent" are the same business failure.
   */
  resolveQuestion?(qid: string, answer: string): Promise<DynamicWorkflowResolveQuestionResult>;
  /**
   * this run List of products for users ( journal `kind = "artifact"` to be id Replacement and version upgrade). UI Cold Recovery and Central Details durable to read.
   * Unknown runId return `undefined`.**Selected Members**, The reason with {@link listRuns}(journal With the product
   * Read by the consumer; `typeof` and detection).
   */
  listArtifacts?(runId: string): Promise<readonly DynamicWorkflowRunArtifact[] | undefined>;
  /**
   * Food for some product `report` Articles, according to journal sequence Upgrade the page (the numbering page of the label).
   * Beyond the border cursor Return to the empty page instead of reporting errors. optional members, reasons with {@link listArtifacts}.
   */
  listArtifactItems?(
    runId: string,
    artifactId: string,
    page: DynamicWorkflowRunArtifactItemPage,
  ): Promise<readonly DynamicWorkflowRunArtifactItem[]>;
  /**
   * Read the bytes of a product version:**first**in journal confirmed by `(runId, artifactId, version)` There is a line
   * `completed` record, then on the line `uri` by tool-artifact store
   * take — any calling by the user id all of
   * Not to be a direct path. no version / Non-Content Products /
   * store The absence → `undefined`. The network is linked ( v4 `workflowRunArtifactRead`, ≤ 512 KiB one piece )
   * Members are eligible for reasons {@link listArtifacts}.
   */
  readArtifact?(
    runId: string,
    artifactId: string,
    version: number,
  ): Promise<DynamicWorkflowRunArtifactBytes | undefined>;
  /**
   * this run Workspace transcript: journal by R
   * `kind ∈ {world-read, world-run}` and then, after that,**Not with original text**.
   *
   * Authorized and {@link readArtifact} The same chain: run must belong to the service ’s parent session, otherwise `undefined`
   * (and “this is no run” the same answer — do not tell the ultra vires
   * caller which half of it is right. The text may contain workspace
   * files
   * Content, so the list does not leave any other session. Selectable members for the same reason {@link listArtifacts}.
   */
  listWorkspaceNodes?(
    runId: string,
  ): Promise<readonly DynamicWorkflowRunWorkspaceNode[] | undefined>;
  /**
   * Body of a workspace node, press `maxBytes` Authorization of the chain {@link listWorkspaceNodes};
   * No of these nodes / non- world to / Not yours run → `undefined`. Members are eligible for reasons {@link listArtifacts}.
   */
  readWorkspaceNodeResult?(
    runId: string,
    siteId: string,
    ordinal: number,
    query: DynamicWorkflowRunWorkspaceNodeResultQuery,
  ): Promise<DynamicWorkflowRunWorkspaceNodeResult | undefined>;
}
