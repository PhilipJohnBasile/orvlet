import type { DynamicWorkflowRunArtifact } from "./dynamic-workflow-run-artifacts.js";
import type { DynamicWorkflowRunError, DynamicWorkflowRunLifecycleStatus, DynamicWorkflowRunStopReason } from "./dynamic-workflow-run-status.js";
import type { DynamicWorkflowRunPendingQuestion } from "./dynamic-workflow-run-events.js";
import type { WorkflowTaskSnapshot } from "./workflow.port.js";

/**
 * run Photo: Following {@link WorkflowTaskSnapshot} The shape (the background task tracker and the notification pipe to read it),
 * Only take `output` relaxation — workflow run the product is the upper layer of the script, the shape is determined by the script, not legacy
 * `Workflow` Type of output of the tool. legacy The port itself does not expand (two sets) workflow The mechanism does not share the port).
 *
 * `reports` The script `report(item)` Progressive products delivered**The original value**, According to the report, from journal of
 * `kind = "report"` the nodes — it is the permanent home of these terms `workflowRuns.reports` there is only a limit
 * memory-only The completion of the notification according to this completed / failed / cancelled Three of the following votes:
 * One is dead 12 one ask on run Still finished 11 one ask It is the life, it is the return `report` Reasons for existence.
 */
export type DynamicWorkflowRunSnapshot = Omit<WorkflowTaskSnapshot, "output"> & {
  output?: unknown;
  /**
   * run The true final word `status` It is the background task
   * General word of the tracker (`stopped` broken `cancelled`, `errored` broken `failed`), Notifications and tools
   * To say the truth, you need to read these two fields`stopReason` only when `runStatus === "stopped"` Time is present.
   */
  runStatus?: DynamicWorkflowRunLifecycleStatus;
  stopReason?: DynamicWorkflowRunStopReason;
  /** Start this run the session ( journal of parent_session_id; It is taken when the registration item is present). */
  parentSessionId?: string;
  /** this run Which is modified run; No amendments are absent. */
  resumedFrom?: string;
  /** this run Which amendment is stopped and replaced; not replaced is absent. */
  supersededBy?: string;
  /**
   * this run its own concurrency upper bound (`dwf_run.caps_max_concurrency`), **Only at the lower than the current roof**:
   * Running on the roof run “No absence,” and `reports` The same rules).`AmendWorkflow` of
   * `resolveInput` He decided to ignore `max_concurrency` What time to use.
   */
  maxConcurrency?: number;
  /**
   * this run The sub-agent model ( journal event `run-launched` The one, the standard form
   * `providerId/modelId[$reasoningLevel]`, **Only in old time**: Inherit the session model run No to say
   * ("“No absence” and `maxConcurrency` The same rules).
   * This is a string and not a string {@link ModelSelection}: The reading page is only used to display with the original recharge, and no one value according to the field.
   */
  subagentModel?: string;
  /**
   * The script file for this run, as an absolute path, from the journal event `run-launched`. **Only present when this run recorded the file**.
   *
   * The completion notification uses it to change "revise the script and submit it again" to "edit the file in place and submit again"; `path` is modified, so it must be
   * readable from the snapshot; the user-facing UI does not display it (unlike `subagentModel`, which appears on the run panel).
   */
  scriptPath?: string;
  /** Structural failure (and {@link DynamicWorkflowRunDetail.error} The source; the basic `error` It is her message. */
  failure?: DynamicWorkflowRunError;
  reports?: readonly unknown[];
  /**
   * Stay in this moment run Up, wait for the main agent to answer upgrading questions.
   *
   * **Projects from memory records, not journal Recovered**: journal there is `escalation-raised` and
   * `escalation-resolved` two kinds of events, but “who is now in the debt of a answer” is a living fact within the process — replaced out
   * Unjusted raised Only lies after the death of the process deferred The process has already disappeared resume will give actor
   * Request and get new qid).
   *
   * This is the notification was removed ( stale branch generation / shutdown drop)after that**Question the bottom**: The owner of any
   * The time can be re-detected by the existing observation side of the question to be answered. zero time the entire field is absent (no empty number group).
   */
  pendingQuestions?: readonly DynamicWorkflowRunPendingQuestion[];
  /**
   * this run Published**User Product**, In the first order, it comes from
   * journal of `kind = "artifact"` to — it is a permanent version of history (`workflowRuns.artifacts` only bringing
   * The latest version of the data). and `reports` The same rules:**Only at the end**to read (`getTask` Repeated and produced
   * The consumer is the final notification and GetWorkflowRun); The whole field is absent during the part.
   *
   * ⚠ The term: here artifact It is a script `artifact.*` Published to the user to see the product, with this type of `output`
   * (The scripture’s top layer returns the value, the engine is called inside `RunSettlement.artifact`)No matter .
   */
  artifacts?: readonly DynamicWorkflowRunArtifact[];
};
