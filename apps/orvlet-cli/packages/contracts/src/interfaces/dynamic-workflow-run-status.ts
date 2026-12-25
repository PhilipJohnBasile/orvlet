// ————————————————————————————————————————————————————————————————
// run In the province ( ListWorkflowRuns / GetWorkflowRun The number)
// ————————————————————————————————————————————————————————————————

/**
 * run the life cycle status. literally and journal of `dwf_run.status` together, but**It is intentionally declared here**
 * Not from @orvlet/dynamic-workflow import: The port only carries JSON Form, the engine’s vocabulary once entering
 * contracts, Each layer of the port holders will compile the time depending on the engine’s internal type (and {@link DynamicWorkflowRunEvent}
 * of `type` The same argument).
 *
 * and {@link DynamicWorkflowRunSnapshot} of status The latter is a glossary of the back-office task trackers, and it’s not the same as the other two
 * the `pending` to enter `running`. The interior must be kept `pending` — "The engine has not been built, the engine has not yet been built.”
 * The model can understand and make a meaningful difference.
 */
export type DynamicWorkflowRunLifecycleStatus =
  | "completed"
  | "errored"
  | "pending"
  | "running"
  | "stopped";

/**
 * `stopped` The reason:`user` Users cancelled / `model` The main agent
 * TaskStop / `provider` Confirmation Model Side Error / `interrupted` Process loss or sandbox failure / `superseded`
 * was once AmendWorkflow Stop and replace the first four resume, `superseded` not to be a successor;
 * `errored`(The script error) no. literally and engine `RunStopReason` The group, intentionally re-proclamate here.
 */
export type DynamicWorkflowRunStopReason =
  | "user"
  | "model"
  | "provider"
  | "interrupted"
  | "superseded";

/** {@link DynamicWorkflowRunPort.listRuns} The search bag. */

/**
 * run Progress and dose (observation, no upper limit).`nodesObserved`
 * is**The number of boots**(Three-stage and), never add to the “total number of steps”: the dynamic workflow has no static total number, but
 * `queued` It exists only in the event location, not falling.
 */
export interface DynamicWorkflowRunUsage {
  spentTokens: number;
  nodesObserved: number;
  nodesRunning: number;
  nodesCompleted: number;
  nodesFailed: number;
}

/** a actor The site examples.`persona` Untold: The whole part system prompt It is a natural unlimited field on the port. */
export interface DynamicWorkflowRunActor {
  siteId: string;
  ordinal: number;
  name?: string;
}

/** one one `log()` The story. */
export interface DynamicWorkflowRunLogEntry {
  sequence: number;
  /** The port has a line line line ({@link DYNAMIC_WORKFLOW_RUN_EVENT_PAYLOAD_LIMITS})There is limitation. */
  message: string;
  /**
   * This incident falls journal the moment (`dwf_event.time_created`). The number is set, and the moment answered “How long ago” —
   * The three groups of fields on the circumstances are all according to this measurement age, and the story-trap has no reason to use another.**No old of this
   * journal The absence**, It is not the age of reading, it is not the time of reading `Date.now()` to the bottom.
   */
  at?: number;
}

/** Structured failure. `code` stability is key—the model must be able to distinguish between "the process is dead" and "the script actually failed". */
export interface DynamicWorkflowRunError {
  code: string;
  message: string;
  /** only when `code === "ProviderStop"` At the time (the engine) `ProviderStopDetails` of JSON and mirror). */
  providerStop?: DynamicWorkflowRunProviderStop;
}

/** `ProviderStop` Structure of the engine (Motor) `ProviderStopDetails` The mirror, the port only carries JSON the form). */
export interface DynamicWorkflowRunProviderStop {
  kind: "auth" | "not_configured" | "model_unavailable" | "invalid_request" | "quota" | "other";
  reason: string;
  providerId?: string;
  providerLabel?: string;
  modelId?: string;
  providerCode?: string;
  subagent?: string;
  subagentName?: string;
  phase?: string;
  rawMessage?: string;
  resetAt?: number;
}
