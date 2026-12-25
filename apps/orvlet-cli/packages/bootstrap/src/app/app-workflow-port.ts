import type { TurnOrigin } from "@orvlet/shared/dec2026-audit-hardening";
import type {
  ExpertWorkflowCommandResult,
  StartSavedWorkflowRunResult,
  AmendWorkflowRunSettingsInput,
  AmendWorkflowRunSettingsResult,
} from "@orvlet/core";
import type {
  DynamicWorkflowRunArtifact,
  DynamicWorkflowRunArtifactBytes,
  DynamicWorkflowRunArtifactItem,
  DynamicWorkflowRunWorkspaceNode,
  DynamicWorkflowRunWorkspaceNodeResult,
  DynamicWorkflowRunEvent,
  DynamicWorkflowRunResumeResult,
  DynamicWorkflowRunProgressPayload,
  DynamicWorkflowRunSessionSummary,
  TraceContext,
  WorkflowEvent,
  WorkflowRunListItem,
} from "@orvlet/contracts";
import type { SubmitPromptOptions } from "./prompt-types.js";

export interface OrvletAppWorkflowPort {
  /**
   * workflow run event log subpage (detail page / audit page). optional capability: dwf journal unavailable run service
   * the whole is unstructured; this method reports absence; the capability
   * being unavailable does not support errors rather than empty pages —
   * "There are two things: no events and 'this session doesn't have the capacity to do it'."
   *
   * cursor = journal sequence (`appendEvent` distributed single, same as `workflowRuns[].lastEventSequence`;
   * a cursor beyond the boundary returns an empty page without error.
   */
  listDynamicWorkflowRunEvents?(input: {
    runId: string;
    afterSequence?: number;
    limit?: number;
  }): Promise<DynamicWorkflowRunEvent[]>;
  /**
   * Restore one dwf run. Optional ability, absence of conditions
   * {@link listDynamicWorkflowRunEvents}. The road to success port.resume Otherwise responsible**Tracking the heavy arm**
   * (runtime.trackResumedDynamicWorkflowRun): Lost it, recovered run not cancelled, completed the loss of notification,
   * The session is used as a free bar. Failed to structure reason return to
   * (no) throw) — five reasons for calling
   * Expected business branches.
   */
  resumeWorkflowRun?(input: {
    workId: string;
    name?: string;
    /** The origin of the command (row #3453); absent: the person's own click in this window. */
    turnOrigin?: TurnOrigin;
  }): Promise<DynamicWorkflowRunResumeResult>;
  /**
   * The center directly starts a saved workflow. GUI Building a target project
   * Empty session back to it `startSavedWorkflow`: agent Analysis saved The source + Examination is true + Clean and clean with one
   * controlOnly"Start the wheel and put the user’s real action into the session `port.submit` start run (No model round, no play
   * `CreateWorkflow` confirm the window — the user’s click in the center is
   * consent). Optional ability, absence conditions with
   * {@link resumeWorkflowRun}(none dwf Ports are not registered; the port return capacity does not support errors) `reason`
   * Return to (no) throw) — six reasons are all the calling party’s expected
   * business branches, `message` carrying people to read diagnosis to present
   * within the window;
   * ①② The phase fails**Before any persistence**(none run, No news, no events, no tasks, GUI according to this `deleteSession`
   * Recovering the vacant session, the rewrite appears only actually started run.
   */
  startSavedWorkflow?(input: {
    name: string;
    scope?: "project" | "global";
    args?: Record<string, unknown>;
    /** The origin of the command (row #3453); absent: the person's own click in this window. */
    turnOrigin?: TurnOrigin;
  }): Promise<StartSavedWorkflowRunResult>;
  /**
   * GUI"“Change one” run The sub-agent model with the upper world: modify new with the same script run, No model wheels, no open confirmation windows. optional capacity: port
   * Absence, or ports are not `amend` / `getScript` do not register it then (the gateway reports an unsupported-capability error). Represent failure as a structured `reason`
   * return — everything happens before anything is stopped or newly built.
   */
  amendWorkflowRunSettings?(
    input: Omit<AmendWorkflowRunSettingsInput, "traceContext">,
  ): Promise<AmendWorkflowRunSettingsResult>;
  /**
   * workflow run The upper page (reactivated after finding query). optional ability, absence conditions with
   * {@link listDynamicWorkflowRunEvents}; journal no short query when
   * returning to the list (fair answer) —
   * memory journal of run I would not live the process.)`resumable` by resume The same word of the door is good.
   */
  listDynamicWorkflowRuns?(input: { limit?: number }): Promise<DynamicWorkflowRunSessionSummary[]>;
  /**
   * workflow run Cold playback: under the name of Ben session,`excludeRunIds`
   * outside of run from journal return to progress event load, cooling feed
   * them as memory event to the same reducer —
   * `workflowRuns` Projects therefore consistent before reboot. optional ability, absence conditions with {@link listDynamicWorkflowRuns}.
   */
  replayDynamicWorkflowRuns?(input: {
    excludeRunIds: ReadonlySet<string>;
  }): Promise<DynamicWorkflowRunProgressPayload[]>;
  /**
   * workflow run of**User Product**3 Responses to Capacity
   * Register together, absence together: they are the same journal Three pieces of reading, part present only will give UI Get one
   * There are cards but cannot open the side board. absence conditions with {@link listDynamicWorkflowRunEvents}, Three other ports
   * The eligible members must be there.
   *
   * ⚠ The term: here artifact It is a script `artifact.*` Published to**user**The output is not the engine inside
   * "The script’s top layer returns the value.”
   *
   * Unknown runId Back to `undefined`(The network is one not found); The Parts run Return to the number.
   */
  listDynamicWorkflowRunArtifacts?(input: {
    runId: string;
  }): Promise<readonly DynamicWorkflowRunArtifact[] | undefined>;
  /**
   * Give a pre-set sign `report` Page of the article ( cursor = journal sequence, Strictly greater than that).
   * `limit` on the internet, it is here **accurately** fulfilled — calling
   * the “upper limit” + 1 "detection hasMore.
   * The absence conditions {@link listDynamicWorkflowRunArtifacts}.
   */
  listDynamicWorkflowRunArtifactItems?(input: {
    runId: string;
    artifactId: string;
    afterSequence?: number;
    limit: number;
  }): Promise<readonly DynamicWorkflowRunArtifactItem[]>;
  /**
   * Read a product version**All of**byte; part to the network gate (≤ 512 KiB Authorization chain on the port implementation side:
   * to be run Must belong to Ben session ∧ journal there is `(artifactId, version)` of completed Well, then take it
   * **on the way** uri go to store read — any calling by the user id it is
   * never a direct path.
   * No version / Pre-set sign (no bits)/ store The absence is back `undefined`.
   * The absence conditions {@link listDynamicWorkflowRunArtifacts}.
   */
  readDynamicWorkflowRunArtifact?(input: {
    runId: string;
    artifactId: string;
    version: number;
  }): Promise<DynamicWorkflowRunArtifactBytes | undefined>;
  /**
   * workflow run Workspace transcript: `files.*` /
   * `git.*` / `world.run` of journal Yes, two items registered together, together absent (list) + One point of the node has a line).
   * Authorization on the port ( run Must belong to Ben session; not to you run / Unknown run all back `undefined`.
   * The absence conditions {@link listDynamicWorkflowRunArtifacts}.
   */
  listDynamicWorkflowRunWorkspaceNodes?(input: {
    runId: string;
  }): Promise<readonly DynamicWorkflowRunWorkspaceNode[] | undefined>;
  readDynamicWorkflowRunNodeResult?(input: {
    runId: string;
    siteId: string;
    ordinal: number;
    maxBytes: number;
  }): Promise<DynamicWorkflowRunWorkspaceNodeResult | undefined>;
  expertWorkflowStatus(options?: {
    abortSignal?: AbortSignal;
    definitionId?: string;
    runId?: string;
    workflowKind?: string;
  }): Promise<ExpertWorkflowCommandResult>;
  workflowStatus?(options?: {
    abortSignal?: AbortSignal;
    definitionId?: string;
    runId?: string;
    workflowKind?: string;
  }): Promise<ExpertWorkflowCommandResult>;
  validateWorkflowScript?(input: { scriptPath: string }): Promise<ExpertWorkflowCommandResult>;
  runWorkflowScript?(
    input: { args?: unknown; resumeFromRunId?: string; scriptPath: string },
    options?: SubmitPromptOptions,
  ): Promise<ExpertWorkflowCommandResult>;
  resumeWorkflowScript?(
    input: { runId: string },
    options?: SubmitPromptOptions,
  ): Promise<ExpertWorkflowCommandResult>;
  scriptWorkflowStatus?(options?: { runId?: string }): Promise<ExpertWorkflowCommandResult>;
  listScriptWorkflows?(options?: { limit?: number }): Promise<ExpertWorkflowCommandResult>;
  retryWorkflow?(options?: {
    abortSignal?: AbortSignal;
    activityId?: string;
    definitionId?: string;
    nodeId?: string;
    onEvent?: SubmitPromptOptions["onEvent"];
    phase?: string;
    runId?: string;
    traceContext?: TraceContext;
    workflowKind?: string;
  }): Promise<ExpertWorkflowCommandResult>;
  listExpertWorkflows?(options?: {
    abortSignal?: AbortSignal;
    definitionId?: string;
    limit?: number;
    workflowKind?: string;
  }): Promise<WorkflowRunListItem[]>;
  listWorkflows?(options?: {
    abortSignal?: AbortSignal;
    definitionId?: string;
    limit?: number;
    workflowKind?: string;
  }): Promise<WorkflowRunListItem[]>;
  readExpertWorkflowEvents?(options: {
    abortSignal?: AbortSignal;
    limit?: number;
    runId: string;
  }): Promise<WorkflowEvent[]>;
  readWorkflowEvents?(options: {
    abortSignal?: AbortSignal;
    limit?: number;
    runId: string;
  }): Promise<WorkflowEvent[]>;
  resumeExpertWorkflow(options?: {
    abortSignal?: AbortSignal;
    definitionId?: string;
    onEvent?: SubmitPromptOptions["onEvent"];
    runId?: string;
    traceContext?: TraceContext;
    workflowKind?: string;
  }): Promise<ExpertWorkflowCommandResult>;
  resumeWorkflow?(options?: {
    abortSignal?: AbortSignal;
    definitionId?: string;
    onEvent?: SubmitPromptOptions["onEvent"];
    runId?: string;
    traceContext?: TraceContext;
    workflowKind?: string;
  }): Promise<ExpertWorkflowCommandResult>;
  stopExpertWorkflow(options?: {
    abortSignal?: AbortSignal;
    definitionId?: string;
    runId?: string;
    workflowKind?: string;
  }): Promise<ExpertWorkflowCommandResult>;
  stopWorkflow?(options?: {
    abortSignal?: AbortSignal;
    definitionId?: string;
    runId?: string;
    workflowKind?: string;
  }): Promise<ExpertWorkflowCommandResult>;
  runExpertWorkflowBackground?(
    input: { definitionId?: string; task: string; workflowKind?: string },
    options?: SubmitPromptOptions,
  ): Promise<ExpertWorkflowCommandResult>;
  runWorkflowBackground?(
    input: { definitionId?: string; task: string; workflowKind?: string },
    options?: SubmitPromptOptions,
  ): Promise<ExpertWorkflowCommandResult>;
  runExpertWorkflow(
    input: { definitionId?: string; task: string; workflowKind?: string },
    options?: SubmitPromptOptions,
  ): Promise<ExpertWorkflowCommandResult>;
  runWorkflow?(
    input: { definitionId?: string; task: string; workflowKind?: string },
    options?: SubmitPromptOptions,
  ): Promise<ExpertWorkflowCommandResult>;
}
