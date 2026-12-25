/* eslint-disable max-lines -- Orvlet task wrapper service Interface is concentrated app/runtime API, Disintegration will make the replacement phase harder to track. */
import type {
  ClaudeExportInspect, ClaudeExportToken, ClaudeExportCommit, ClaudeExportInspection, ClaudeExportCommitResult,
} from "@orvlet/shared/claude-data-export";
import type {
  ClaudeCodeSessionApply, ClaudeCodeSessionApplyResult, ClaudeCodeSessionDiscover,
  ClaudeCodeSessionDiscovery, ClaudeCodeSessionPreview, ClaudeCodeSessionStage, ClaudeCodeSessionToken,
} from "@orvlet/shared/claude-code-session-import-wizard";
import type {
  WelcomeImportRequest, WelcomeImportResult, WelcomeProjectDiscovery,
} from "@orvlet/shared/welcome-wizard";
import type { Event } from "@orvlet/rpc";
import { ServiceChannels } from "@orvlet/shared";
import type {
  AppControlCommandResult,
  AppControlWorkerWorkflow,
  AppControlWorkflowGate,
  ChapterPinRecord,
  SuggestedTaskRecord,
  TaskProviderAccountView,
} from "@orvlet/shared";
import type { CommandPayloadMap } from "@orvlet/shared/orvlet-protocol-v4";
import { createServiceDescriptor } from "#src/descriptors.js";
import type {
  MultiRepositoryMigrationPipelineRecord,
  MultiRepositoryMigrationPipelineScope,
  StartMultiRepositoryMigrationPipelineRequest,
} from "./multiRepositoryMigrationPipelineTypes.js";
import type {
  OrvletImportSessionsResult,
  OrvletImportableSessionCandidate,
  OrvletSessionCompactResult,
  OrvletSessionGoalAction,
  OrvletSessionGoalResult,
  OrvletTaskCreateResult,
  OrvletTaskMeta,
  OrvletStreamEvent,
  OrvletTaskMode,
  OrvletConfigOption,
  OrvletError,
  OrvletAssistantMessageFeedback,
  OrvletPromptAttachment,
  OrvletProvider,
  OrvletWorkspaceEvent,
  TraceId,
  OrvletSessionFile,
  OrvletAgentMcpServer,
  OrvletTaskSnapshot,
  OrvletTaskSnapshotBody,
  OrvletTaskSnapshotToolCallsSlice,
  OrvletTaskSnapshotRefContent,
  OrvletEnqueueTaskCommandResult,
  OrvletCancelTaskCommandResult,
  OrvletTaskClientMode,
  OrvletTaskTokenUsageResult,
  OrvletPermissionResponse,
  ModelSelection,
  OrvletBackgroundTurnAttribution,
} from "@orvlet/shared";
import type {
  SessionMessageDeliveryResult,
  SessionMessageSendRequested,
} from "#src/session/sessionMailbox.js";
import type {
  CrossSessionInboundPolicy,
  CrossSessionPendingMessage,
} from "#src/session/crossSessionMessageStore.js";
import type {
  OrvletTaskListQuery,
  OrvletTaskListResult,
  OrvletTaskListSortBy,
  OrvletTaskListWorkspaceScope,
  OrvletWorkspaceEventSubscriptionParams,
  OrvletGroupedTaskView,
  OrvletGroupedTaskViewOrderInput,
  OrvletGroupedTaskViewQuery,
  OrvletGroupedTaskViewStructure,
  OrvletProjectMirrorCollectionsPreview,
  OrvletTaskGroup,
  OrvletTaskGroupColor,
} from "#src/session/orvletTaskListTypes.js";

export interface OrvletTaskSnapshotWithEtagResult {
  snapshot: OrvletTaskSnapshot | null;
  etag?: string;
  notModified?: boolean;
}

/** the same workspace The fixed archive removes the collection; each goal to be followed is exactly one result. */
export interface OrvletArchivedTaskDeletionResult {
  deletedTaskIds: string[];
  skippedTaskIds: string[];
  failedTaskIds: string[];
}

export type OrvletCrossSessionMessageDeliveryResult =
  | "accepted"
  | "held"
  | "refused"
  | "stale_target"
  | "inbox_full"
  | "message_id_conflict";

export type OrvletCrossSessionMessageResolutionResult =
  | "accepted"
  | "refused"
  | "not_found"
  | "stale_target"
  | "preview_mismatch";

export interface OrvletCrossSessionWorkspaceRoute {
  workspacePath: string;
  workspaceIdentity?: string;
  /** Runtime route for this exact workspace attachment; never substitutes for workspaceIdentity. */
  remoteSessionId?: string;
}

/** The message that appears in a model request (text) / The tool calls / Results of the tool / Other primary structures. */
export type OrvletModelTrajectoryContentPart =
  | { kind: "text"; text: string }
  | { kind: "reasoning"; text: string }
  | { kind: "tool-call"; toolCallId?: string; toolName: string; input?: unknown }
  | { kind: "tool-result"; toolCallId?: string; toolName?: string; output?: unknown }
  | { kind: "image"; mediaType?: string }
  | { kind: "unknown"; raw: unknown };

/** A single conversation message ( system / user / assistant / tool). */
export interface OrvletModelTrajectoryMessage {
  role: string;
  parts: OrvletModelTrajectoryContentPart[];
}

/** model_io The record is unified token The quantity. */
export interface OrvletModelTrajectoryUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  reasoningTokens?: number;
}

export type OrvletModelTrajectoryCallSourceKind =
  | "main"
  | "sidecar"
  | "subagent"
  | "compact"
  | "unknown";

export interface OrvletModelTrajectoryCallSource {
  kind: OrvletModelTrajectoryCallSourceKind;
  querySource?: string;
}

/**
 * One Model Call (One Model Call) model_io The track consists of multiple calls in time order.
 * request.messages This request is sent to the model in full below (with rotating growth),
 * response This is the new content that this call model produces.
 */
export interface OrvletModelTrajectoryRecord {
  requestId: string;
  attempt: number;
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
  turnId?: string;
  traceId?: string;
  callSource?: OrvletModelTrajectoryCallSource;
  model: {
    modelId?: string;
    providerId?: string;
    role?: string;
    source?: string;
  };
  request: {
    messages: OrvletModelTrajectoryMessage[];
    toolNames: string[];
  };
  response?: {
    finishReason?: string;
    text?: string;
    reasoningText?: string;
    toolCalls: OrvletModelTrajectoryContentPart[];
    usage?: OrvletModelTrajectoryUsage;
    responseId?: string;
    modelId?: string;
  };
  error?: {
    name: string;
    message: string;
    stack?: string;
  };
}

/** Some of task/session The full model calls track. */
export interface OrvletModelTrajectory {
  taskId: string;
  /** runtime Supports the reading model-io The trail (only Orvlet Agent persist to disk model-io). */
  available: boolean;
  records: OrvletModelTrajectoryRecord[];
  /** The source file in life is an absolute path, easy to investigate. */
  sourceFiles: string[];
  /** Is it cut off because it exceeds the maximum limit (only retained recently) N The article). */
  truncated: boolean;
}

export type {
  OrvletTaskListKind,
  OrvletTaskListQuery,
  OrvletTaskListResult,
  OrvletTaskListSortBy,
  OrvletTaskListWorkspaceScope,
  OrvletWorkspaceEventSubscriptionParams,
  OrvletGroupedTaskRef,
  OrvletGroupedTaskView,
  OrvletGroupedTaskViewNode,
  OrvletGroupedTaskViewOrderInput,
  OrvletGroupedTaskViewQuery,
  OrvletGroupedTaskViewStructure,
  OrvletGroupedTaskViewStructureMember,
  OrvletGroupedTaskViewStructureTopOrder,
  OrvletGroupedTaskViewTopLevelNodeRef,
  OrvletProjectMirrorCollectionsPreview,
  OrvletTaskGroup,
  OrvletTaskGroupColor,
} from "#src/session/orvletTaskListTypes.js";

/** a task Enter the final result of the round and re-writing the result of the run for the backstation (temporary task). */
export interface OrvletTaskTerminalOutcome {
  workspacePath?: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  turnId?: string;
  turnSequence?: number;
  taskId: string;
  /** The corresponding input round id (= sendPrompt of traceId/inputId), To be used to accurately match a given shipping. */
  inputId?: string;
  outcome: "succeeded" | "failed" | "stopped";
  /** The wrong information when failing. */
  error?: string;
  /** Set when the turn ended because the user stopped it (v4 phase completedInterrupted). */
  interrupted?: true;
}

/** Once the entrance round has been truly accepted, session You can safely accept the next entry. */
export interface OrvletTaskReadyOutcome {
  taskId: string;
  reason: "prompt_completed" | "prompt_failed";
}

/**
 * IOrvletTaskService — Orvlet task wrapper API Service interface
 *
 * UI, remote controller Through this level of access task wrapper The state; core session The state of
 * Orvlet Agent server The new function should be priority IOrvletSessionService.
 */
export interface IOrvletTaskService {
  // ---- The life cycle ----

  /** check agent runtime is available */
  initialize(params: { workspacePath: string; workspaceIdentity?: string }): Promise<{ available: boolean; version?: string }>;

  /** Release only for pre-heating vacancies workspace Session, avoid cutting away tab Continue to empty */
  releaseWorkspacePreparation(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    provider?: OrvletProvider;
  }): Promise<void>;

  // ---- Task/Session management ----

  /** Existing worker admission owner, shared by runtime tools and confirmed public task starts. */
  startAppControlWorker(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    parentTaskId: string;
    requestId: string;
    operation: Extract<import("@orvlet/shared").AppControlOperation, { kind: "start_worker" }>;
  }): Promise<import("@orvlet/shared").OrvletAppControlResponse>;

  /** create Orvlet session and sync task The index. */
  createTask(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    provider?: OrvletProvider;
    mode?: OrvletTaskMode;
    /** Official model selection; the product is no longer dissolved after the border is fixed model/thoughtLevel. */
    modelSelection?: ModelSelection;
    /** @deprecated Only for old call boundaries that are not yet migrated to read. */
    model?: string;
    /** @deprecated Only for old call boundaries that are not yet migrated to read. */
    thoughtLevel?: string;
    /** Host-owned durable admission id; replay reconciles exact stored creation metadata. */
    creationOperationId?: string;
    /** Reconcile only: never start a create when the operation receipt is missing. */
    reconcileCreationOnly?: boolean;
    remoteSessionId?: string;
    draftSessionId?: string;
    forkedFromTaskId?: string;
    /** The task whose agent started this one; the sidebar nests it there (specs/nested-sessions-hierarchy.md). */
    parentTaskId?: string;
    /** Initial tracked gate state for an app-control worker task. */
    workerWorkflow?: AppControlWorkerWorkflow;
    /** Stable first-assignment receipt, persisted before CommandInbox admission. */
    workerStartReceipt?: NonNullable<OrvletTaskMeta["workerStartReceipt"]>;
    mcpServers?: OrvletAgentMcpServer[];
    /**
     * MCP servers added for this task only (a recipe's extensions, specs/recipes.md). They never
     * replace a server of the same name the task already has.
     */
    extraMcpServers?: OrvletAgentMcpServer[];
    /** The only tools the task may use (a recipe's `tools`); narrowing only. */
    toolAllowlist?: string[];
    /** The time of the assignment is marked automation, Falled tasks-index of cron_automation_id and enter cron The group. */
    automationId?: string;
    /**
     * No interface shipping will first create an empty session, Send the first item immediately V4 Introduction: Used at this time deferred,
     * Let the entrance admission in writing session_input The external key account is first unified and sustained session The main record.
     */
    deferPersistenceUntilFirstPrompt?: boolean;
    /** Frozen new-task permission selection; runtime admission remains authoritative. */
    permissionProfile?: CommandPayloadMap["createSession"]["permissionProfile"];
    /** Main-agent profile id (specs/agent-profiles.md); forwarded as createSession.agentProfile. */
    agentProfile?: string;
    /**
     * External ACP agent that carries out the task (specs/external-agents.md; rows 3222/3229): the
     * delegation target of a seat or a child task. The runtime must advertise `externalAgents`.
     */
    externalAgent?: { agentId: string; useWorktree: boolean; nativeSessionId?: string; executionRole?: "text-only" | "read-only" };
  }): Promise<OrvletTaskCreateResult>;

  /** Runs a reviewed, local-only sequence of ordinary tasks across selected repositories. */
  startMultiRepositoryMigrationPipeline(params: StartMultiRepositoryMigrationPipelineRequest): Promise<MultiRepositoryMigrationPipelineRecord>;
  listMultiRepositoryMigrationPipelines(params: MultiRepositoryMigrationPipelineScope): Promise<MultiRepositoryMigrationPipelineRecord[]>;
  stopMultiRepositoryMigrationPipeline(params: MultiRepositoryMigrationPipelineScope & { pipelineId: string }): Promise<MultiRepositoryMigrationPipelineRecord | null>;
  resumeMultiRepositoryMigrationPipeline(params: MultiRepositoryMigrationPipelineScope & { pipelineId: string }): Promise<MultiRepositoryMigrationPipelineRecord | null>;

  /** Host-owned durable scheduled delivery, through the existing session owner and CommandInbox. */
  rejectScheduledPrompt(operation: import("@orvlet/shared/scheduled-delivery").ScheduledRunOperation): Promise<import("@orvlet/shared/scheduled-delivery").ScheduledAdmission>;
  queryScheduledPromptCompletion(operation: import("@orvlet/shared/scheduled-delivery").ScheduledRunOperation): Promise<OrvletTaskTerminalOutcome | null>;
  prepareScheduledTask(operation: import("@orvlet/shared/scheduled-delivery").ScheduledRunOperation): Promise<void>;
  queryScheduledPrompt(operation: import("@orvlet/shared/scheduled-delivery").ScheduledRunOperation): Promise<import("@orvlet/shared/scheduled-delivery").ScheduledAdmission>;
  admitScheduledPrompt(operation: import("@orvlet/shared/scheduled-delivery").ScheduledRunOperation): Promise<import("@orvlet/shared/scheduled-delivery").ScheduledAdmission>;

  /** sending prompt to designate task */
  sendPrompt(
    params: {
      taskId: string;
      workspacePath?: string;
      workspaceIdentity?: string;
      remoteSessionId?: string;
      traceId: TraceId;
      queryId?: string;
      messageId?: string;
      content: string;
      attachments?: OrvletPromptAttachment[];
      clientId?: string;
      clientLabel?: string;
      clientMode?: OrvletTaskClientMode;
      /** Host-owned repair observation fence; never forces, queues or preempts a foreign turn. */
      freshProviderSession?: true;
      repairOwner?: CommandPayloadMap["sendText"]["repairOwner"];
      /** current turn Additional hidden tools; and session/automation Self-binding tool isolation rules are combined. */
      toolDenylist?: string[];
      /** Standard model choice; free-time tasks are the same Registry / ModelFactory create Model. */
      modelSelection?: CommandPayloadMap["sendText"]["modelSelection"];
      /** Single implementation of restrictions and dynamic identification rights; only idle start-now Accept, not entering the ordinary group. */
      modelExecution?: CommandPayloadMap["sendText"]["modelExecution"];
      /** Caller-supplied JSON Schema (<= 32 KB) requiring `submit_output` on this turn (specs/typed-turn-outputs.md). */
      outputSchema?: Record<string, unknown>;
    } & OrvletBackgroundTurnAttribution,
  ): Promise<void>;

  /** Persist or read the recipient's per-task inbound policy and held-message inbox. */
  getCrossSessionMessagePolicy(
    params: OrvletCrossSessionWorkspaceRoute & { taskId: string },
  ): Promise<CrossSessionInboundPolicy>;
  setCrossSessionMessagePolicy(
    params: OrvletCrossSessionWorkspaceRoute & { taskId: string; policy: CrossSessionInboundPolicy },
  ): Promise<void>;
  listPendingCrossSessionMessages(
    params: OrvletCrossSessionWorkspaceRoute & { taskId: string; limit?: number },
  ): Promise<CrossSessionPendingMessage[]>;
  /** Policy and task ownership are rechecked before the target's normal input path is called. */
  deliverCrossSessionMessage(
    params: OrvletCrossSessionWorkspaceRoute & {
      fromTaskId: string;
      toTaskId: string;
      messageId: string;
      content: string;
      createdAt: number;
    },
  ): Promise<OrvletCrossSessionMessageDeliveryResult>;
  resolvePendingCrossSessionMessage(
    params: OrvletCrossSessionWorkspaceRoute & {
      taskId: string;
      messageId: string;
      decision: "accept" | "refuse";
      expectedFromTaskId: string;
      expectedContent: string;
    },
  ): Promise<OrvletCrossSessionMessageResolutionResult>;
  /** Wait for a real running-to-ready transition reported by the exact target owner. */
  waitForCrossSessionTaskIdle(
    params: OrvletCrossSessionWorkspaceRoute & {
      taskId: string;
      timeoutMs: number;
      signal?: AbortSignal;
    },
  ): Promise<"idle" | "timeout" | "stale_target">;

  deliverSessionMessage(
    request: SessionMessageSendRequested,
  ): Promise<SessionMessageDeliveryResult>;

  sendSessionMessageDeliveryResult(result: SessionMessageDeliveryResult): Promise<void>;

  /** the task runtime command Submitted to host; Representative Return owner host has been received. */
  enqueueTaskCommand(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskId: string;
    commandId: string;
    traceId: TraceId;
    queryId?: string;
    type: "send_prompt";
    content: string;
    attachments?: OrvletPromptAttachment[];
    clientId?: string;
    clientLabel?: string;
    /** Time-to-time mission is delivered host command queue The delay must also be retained automation The above. */
    automationId?: string;
    ownerRunId?: TraceId;
  }): Promise<OrvletEnqueueTaskCommandResult>;

  promoteTaskCommand(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskId: string;
    commandId: string;
    ownerRunId: TraceId;
    clientMode: OrvletTaskClientMode;
  }): Promise<OrvletEnqueueTaskCommandResult>;

  cancelTaskCommand(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskId: string;
    commandId: string;
    ownerRunId?: TraceId;
    clientMode: OrvletTaskClientMode;
  }): Promise<OrvletCancelTaskCommandResult>;

  /** Stop the current production */
  stopGeneration(params: {
    taskId: string;
    workspacePath?: string;
    workspaceIdentity?: string;
    runId?: TraceId;
  }): Promise<void>;

  /** Execution agent The Interior /compact Command; the phone replayable still under shared host and router. */
  compactSession(params: {
    taskId: string;
    workspacePath?: string;
    workspaceIdentity?: string;
    inputId?: string;
    instructions?: string;
    expectedRevision?: number;
  }): Promise<OrvletSessionCompactResult>;

  /** Execution agent The Interior /goal Order: Don’t take it /goal When the ordinary text prompt to send. */
  goalSession(params: {
    taskId: string;
    workspacePath?: string;
    workspaceIdentity?: string;
    inputId?: string;
    action: OrvletSessionGoalAction;
    objective?: string;
    expectedRevision?: number;
  }): Promise<OrvletSessionGoalResult>;

  /** Reply to authorization request */
  respondPermission(params: {
    taskId: string;
    workspacePath?: string;
    workspaceIdentity?: string;
    runId?: TraceId;
    requestId: string;
    optionId: string;
    response: OrvletPermissionResponse;
  }): Promise<boolean>;

  /** Reply to user request ( Elicitation) */
  respondElicitation(params: {
    taskId: string;
    workspacePath?: string;
    workspaceIdentity?: string;
    runId?: TraceId;
    requestId: string;
    action: "accept" | "decline" | "cancel";
    content?: Record<string, unknown>;
    clientMode?: OrvletTaskClientMode;
  }): Promise<boolean>;

  /** close task (Priority session/close; when workspace The next last task Recycling process at the end) */
  closeTask(params: { taskId: string }): Promise<void>;

  /** Recovery is already there task (Recycled workspace grade agent process, if no one is created, then executed session/load) */
  resumeTask(params: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    mode?: OrvletTaskMode;
    model?: string;
    thoughtLevel?: string;
    /** The time-to-time task has been returned targetTaskId, The followers automation The tool is isolated. */
    automationId?: string;
    mcpServers?: OrvletAgentMcpServer[];
  }): Promise<OrvletTaskMeta>;

  /** Listed workspace Next all that have been persistence task */
  listTasks(params: {
    workspacePath: string;
    workspaceIdentity?: string;
  }): Promise<OrvletTaskMeta[]>;

  /** Read the whole pinned task id The list, the truth comes from tasks-index.sqlite */
  listPinnedTaskIds(): Promise<string[]>;

  /** by tasks-index.sqlite In the pinned The current status workspace All of the following pinned task */
  listPinnedTasks(params: {
    workspacePath: string;
    workspaceIdentity?: string;
  }): Promise<OrvletTaskMeta[]>;

  /** to read workspace It has been removed task id; used sessions-index The permanent link of the list membership join */
  listDeletedTaskIds(params: {
    workspacePath: string;
    workspaceIdentity?: string;
  }): Promise<string[]>;

  /**
   * Opened as present workspace scopes aggregate task-list queries; the source of truth is tasks-index.sqlite.
   * Full Version of Search ( searchable_text/snippets)and remoteTimelineTaskStore Additional linking;
   * No search lists walk listTasks/listPinnedTasks/listArchivedTasks, workspace The act
   * client, client, c endpoint of task to + session detail Building (Multi-End Combination)
   */
  listTaskList(params: OrvletTaskListQuery): Promise<OrvletTaskListResult>;

  /** Create the smallest task group; Complete delete followed by group Complete the management function */
  createTaskGroup(params?: {
    title?: string;
    color?: OrvletTaskGroupColor;
  }): Promise<OrvletTaskGroup>;

  /** The name task group; workspaceScopes Only for current notice grouped The view is updated */
  renameTaskGroup(params: {
    groupId: string;
    title: string;
    workspaceScopes?: OrvletTaskListWorkspaceScope[];
  }): Promise<OrvletTaskGroup>;

  /** A collection's one-line description (specs/project-classification.md); empty clears it. */
  setTaskGroupDescription(params: {
    groupId: string;
    description: string;
    workspaceScopes?: OrvletTaskListWorkspaceScope[];
  }): Promise<OrvletTaskGroup>;

  /** update task group the color; workspaceScopes Only for current notice grouped The view is updated */
  updateTaskGroupColor(params: {
    groupId: string;
    color: OrvletTaskGroupColor;
    workspaceScopes?: OrvletTaskListWorkspaceScope[];
  }): Promise<OrvletTaskGroup>;

  /**
   * Puts a collection inside another one, or back at the top level (`parentGroupId: null`); one level only
   * (specs/nested-collections.md). workspaceScopes only announce the change to the open views.
   */
  setTaskGroupParent(params: {
    groupId: string;
    parentGroupId: string | null;
    workspaceScopes?: OrvletTaskListWorkspaceScope[];
  }): Promise<{ groupId: string; parentGroupId: string | null }>;

  /** delete task group; The group should first be included task Go back to top root */
  deleteTaskGroup(params: {
    groupId: string;
    workspaceScopes?: OrvletTaskListWorkspaceScope[];
  }): Promise<void>;

  /** Put a task in a collection (groupId) or remove it from its collection (null); Scheduled is read-only. */
  setTaskCollection(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskId: string;
    groupId: string | null;
  }): Promise<void>;

  /** Count the collections that only mirror one project, for the removal confirmation. */
  previewProjectMirrorCollections(): Promise<OrvletProjectMirrorCollectionsPreview>;

  /** User-confirmed: delete only the project-mirror collection rows; tasks are untouched. */
  removeProjectMirrorCollections(params: {
    workspaceScopes?: OrvletTaskListWorkspaceScope[];
  }): Promise<OrvletProjectMirrorCollectionsPreview>;

  // server grouped Request only back to the original structure (No) join tasks the table),
  // renderer using task The Division + session detail The unified project.

  /**
   * The query Grouped The original structure ( group/member/The top order, no join tasks The table).
   * The client to task Division is the left table join This structure, sessions-index Added in real time detail.
   */
  listGroupedTaskViewStructure(params: {
    workspaceScopes: OrvletTaskListWorkspaceScope[];
  }): Promise<OrvletGroupedTaskViewStructure>;

  /** One Sex Submission grouped The final edition and membership, The service level sqlite transaction The Lack */
  applyGroupedTaskViewOrder(params: OrvletGroupedTaskViewOrderInput): Promise<OrvletGroupedTaskView>;

  /** Listed workspace All are archived task */
  listArchivedTasks(params: {
    workspacePath: string;
    workspaceIdentity?: string;
  }): Promise<OrvletTaskMeta[]>;

  /** Mass archive over-term old tasks; only archive has been completed, no read, no pinned Unopened at the moment task */
  archiveStaleTasks(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    olderThanDays: number;
  }): Promise<OrvletTaskMeta[]>;

  /** removed workspace The time of archiving workspace All unarchived task, Included pinned task */
  archiveWorkspaceTasks(params: {
    workspacePath: string;
    workspaceIdentity?: string;
  }): Promise<OrvletTaskMeta[]>;

  /** Read individual task Local persistence snapshot for the first screen display of the historical task */
  getTaskSnapshot(params: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    messageLimit?: number;
    byteBudget?: number;
    toolLimit?: number;
    clientMode?: OrvletTaskClientMode;
    resumeModelPolicy?: "task-index" | "ui-resolved-only";
    model?: string;
    thoughtLevel?: string;
  }): Promise<OrvletTaskSnapshot | null>;

  /** to read task Photo and carry ETag, supported if-none-match Reduce repetitive package transfer. */
  getTaskSnapshotWithEtag(params: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    messageLimit?: number;
    ifNoneMatch?: string;
    byteBudget?: number;
    toolLimit?: number;
    clientMode?: OrvletTaskClientMode;
    resumeModelPolicy?: "task-index" | "ui-resolved-only";
    model?: string;
    thoughtLevel?: string;
  }): Promise<OrvletTaskSnapshotWithEtagResult>;

  /** by bodyRef Read the big news cut by the first screen budget full original text. */
  getTaskSnapshotBody(params: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    refId: string;
  }): Promise<OrvletTaskSnapshotBody | null>;

  /** by ref Read the full fields of tools or files that are cut by the first screen budget. */
  getTaskSnapshotRef(params: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    refId: string;
  }): Promise<OrvletTaskSnapshotRefContent | null>;

  /** by message + Subject range tools Cuts, used for remote control of the front screen after cutting by string number increased load. */
  getTaskSnapshotToolCallsSlice(params: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    messageIndex: number;
    startToolIndex: number;
    limit: number;
  }): Promise<OrvletTaskSnapshotToolCallsSlice | null>;

  /** Read individual task The light meta (does not include messages/fileChanges), used for the title/provider Showing the bottom */
  getTaskMeta(params: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    /** Only return rows eligible for the cross-session inbox, using the Host index columns. */
    forCrossSessionInbox?: boolean;
  }): Promise<OrvletTaskMeta | null>;

  /** Read the present active task Options of memory configuration, not to do workspace Preheat the bottom */
  getTaskConfigOptions(params: { taskId: string }): Promise<OrvletConfigOption[]>;

  /** Read the link Session The original model choice; not repress from the candidate menu, not effectively analyze or write. */
  getTaskModelSelection(params: { taskId: string }): Promise<ModelSelection | null>;

  /** Sustainable User assistant Local feedback; not injected provider The above. */
  setAssistantMessageFeedback(params: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    turnIndex: number;
    feedback: OrvletAssistantMessageFeedback | null;
  }): Promise<OrvletSessionFile>;

  /** Scanning can be imported Claude originally session; Optional to workspace and filtered. */
  scanImportableClaudeSessions(params: {
    workspacePath?: string;
    workspaceIdentity?: string;
    modifiedSince?: number;
    limit?: number;
  }): Promise<OrvletImportableSessionCandidate[]>;

  /** Imported in Selected Claude originally session, and the smallest generate task snapshot; not communicated workspacePath The time according to the original workspace to import. */
  importClaudeSessions(params: {
    workspacePath?: string;
    workspaceIdentity?: string;
    sessionIds: string[];
  }): Promise<OrvletImportSessionsResult>;

  /**
   * Imports a task bundle as a new task in the chosen project (specs/task-bundles.md). The bundle is
   * untrusted: it is validated again here, and nothing in it runs, is approved or is applied.
   */
  importTaskBundle(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    bundle: unknown;
    fileName: string;
    /** The window's default model for new tasks; never taken from the file. */
    model?: ModelSelection;
  }): Promise<OrvletTaskMeta>;

  /** Host-owned, bounded Claude export review; no transcript or tool is executed. */
  inspectClaudeDataExport?(params: ClaudeExportInspect): Promise<ClaudeExportInspection>;
  importClaudeDataExport?(params: ClaudeExportCommit): Promise<ClaudeExportCommitResult>;
  releaseClaudeDataExport?(params: ClaudeExportToken): Promise<void>;

  /** Conversation import wizard (specs/conversation-import-wizard.md): read-only discovery
   * and staging; only an explicit apply of a staged preview imports, through importTaskBundle. */
  discoverClaudeCodeSessions?(params: ClaudeCodeSessionDiscover): Promise<ClaudeCodeSessionDiscovery>;
  stageClaudeCodeSessionImport?(params: ClaudeCodeSessionStage): Promise<ClaudeCodeSessionPreview>;
  applyClaudeCodeSessionImport?(params: ClaudeCodeSessionApply): Promise<ClaudeCodeSessionApplyResult>;
  releaseClaudeCodeSessionImport?(params: ClaudeCodeSessionToken): Promise<void>;

  /**
   * Welcome wizard (specs/onboarding.md, row 3197): read-only project discovery from the
   * Claude Code, Codex and Pi histories, then a bounded import (200 messages per conversation)
   * through the conversation-import planner and the existing task-bundle owner.
   */
  discoverWelcomeProjects?(): Promise<WelcomeProjectDiscovery>;
  importWelcomeProjects?(params: WelcomeImportRequest): Promise<WelcomeImportResult>;
  /**
   * Aborts the welcome wizard's in-flight import between sessions, using the `importId` from the
   * import request. Sessions already imported stay imported; nothing after the stop is started.
   */
  cancelWelcomeProjectImport?(params: { importId: string }): Promise<void>;

  /** Change task Models */
  setMode(params: { taskId: string; mode: OrvletTaskMode }): Promise<void>;

  /** Change configOption (Models, thinking levels, etc.) return after update configOptions List of */
  setConfigOption(params: {
    taskId: string;
    traceId: TraceId;
    configId: string;
    value: string;
  }): Promise<OrvletConfigOption[]>;

  /** Change the model and return to the service authoritative configOptions */
  setModel(params: {
    taskId: string;
    traceId: TraceId;
    modelSelection: ModelSelection;
  }): Promise<OrvletConfigOption[]>;

  /** Time-to-time task sending special: the model of the shrinking, Think and permissions mode, and let V4 conversation Projection synchronized. */
  setAutomationSessionConfig(params: {
    taskId: string;
    traceId: TraceId;
    modelSelection: ModelSelection;
    thoughtLevel?: string;
    mode?: OrvletTaskMode;
  }): Promise<OrvletConfigOption[]>;

  /** obtained Orvlet Agent Currently structured log file route. */
  getTaskNativeSessionLogFile(params: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
  }): Promise<{
    provider: OrvletProvider | null;
    path: string | null;
    exists: boolean;
  }>;

  /**
   * to read task The corresponding model call track (from ~/.orvlet/cli/{debug,rollout} of model-io JSONL).
   * taskId that is Orvlet Agent of sessionId, by sessionId matched model-io The record.
   */
  getModelTrajectory(params: {
    taskId: string;
    /** Maximum number of calls returned (reserved in time order) N The assumption, 200. */
    limit?: number;
  }): Promise<OrvletModelTrajectory>;

  /** from agent usage A database to read one task/session The cumulative model token The quantity. */
  getTaskTokenUsage(params: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    /** `/session`: also count messages and report the storage path. */
    sessionDetails?: boolean;
  }): Promise<OrvletTaskTokenUsageResult>;

  /**
   * The file that holds this task, when it has one of its own. `path` is null when the task lives
   * only in a shared store (Orvlet Agent tasks are rows in the agent's session database); callers
   * must not invent a path in that case (specs/sidebar-organization.md, "Task menu").
   */
  getTaskSessionFilePath(params: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
  }): Promise<{
    path: string | null;
    exists: boolean;
  }>;

  /**
   * Restart the designation workspace of Orvlet Agent The shared process.
   * Configuration changes need to be used when re-reading the process environment.
   * Optional entry resumeTaskId The current chat session is continued immediately after reboot.
   */
  restartWorkspaceProcess(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    provider?: OrvletProvider;
    resumeTaskId?: string;
    bumpRuntimeEpoch?: boolean;
  }): Promise<void>;

  /** will be permanent task Not visible in the list; CLI session Content continues to be retained */
  deleteTask(params: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
  }): Promise<void>;

  /** Remove only the tasks that are still archived when written; Returns when recovered, deleted or not existing false, not cleaned CLI Session. */
  deleteArchivedTask(params: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
  }): Promise<boolean>;

  /** Execution of the archive conditions is deleted, the unified notification list after the completion of the set; not cleared CLI Session. */
  deleteArchivedTasks(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskIds: string[];
  }): Promise<OrvletArchivedTaskDeletionResult>;

  /** Rename already persistence task */
  renameTask(params: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    title: string;
  }): Promise<OrvletTaskMeta>;

  /**
   * Row 3176 (specs/app-control-tools.md, "Task-control tools"): replace the task's organizational
   * tags outright; an empty list clears them. Tags are normalized (trimmed, deduplicated
   * case-insensitively, at most twenty) and live only in the task index — an agent or the user sets
   * them; the runtime never does.
   */
  setTaskTags(params: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    tags: string[];
  }): Promise<OrvletTaskMeta>;

  /** update task The top state */
  setTaskPinned(params: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    pinned: boolean;
  }): Promise<OrvletTaskMeta>;

  /**
   * Nests tasks under other tasks and orders the tasks that share a parent (specs/nested-sessions-hierarchy.md,
   * "Moving and ordering"). Every update names a task of the workspace, its new parent (null = top level) and
   * its order among its siblings. A task cannot be its own ancestor and a parent must be a live task of the
   * same workspace; the whole call is refused when one update is invalid.
   */
  setTaskTree(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    updates: ReadonlyArray<{
      taskId: string;
      parentTaskId: string | null;
      siblingOrder: number;
      /** Row 2566: the parent lives in this other local folder (project); absent means the task's own workspace. */
      parentWorkspace?: { workspacePath: string; workspaceIdentity?: string };
    }>;
  }): Promise<OrvletTaskMeta[]>;

  /** update task Unreaded state */
  setTaskUnread(params: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    unread: boolean;
    /** Only for read compare-and-clear; In the absence of the province, it remains both unconditional in writing. */
    expectedUnreadAt?: number;
  }): Promise<OrvletTaskMeta>;

  /**
   * The task's read/unread receipt (ledger row 1840): the first unread result and an opaque revision.
   * Clients change the receipt only with the revision they saw (`setTaskReadReceipt`).
   */
  getTaskReadReceipt(params: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
  }): Promise<import("@orvlet/shared").TaskReadReceipt>;

  /** Changes the receipt only if `revision` is current; a stale one returns a conflict with the current receipt. */
  setTaskReadReceipt(params: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    read: boolean;
    revision: string;
  }): Promise<import("@orvlet/shared").TaskReadReceiptUpdateResult>;

  /**
   * A new visible result reached the task: a read task becomes unread (its receipt advances); a task
   * that is already unread keeps its first unread result and its revision.
   */
  noteTaskVisibleResult(params: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
  }): Promise<import("@orvlet/shared").TaskReadReceipt>;

  /**
   * Sets or clears the user's done flag in the task index (specs/task-quick-actions.md §3).
   * Marking completed also clears the unread mark.
   */
  setTaskCompleted(params: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    completed: boolean;
  }): Promise<OrvletTaskMeta>;

  /** Revalidates the current worker and its gates atomically with the completed flag write. */
  completeAppControlWorker(params: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    expectedParentTaskId: string;
  }): Promise<OrvletTaskMeta>;

  /** Atomically appends the next tracked worker gate in the task index. */
  recordAppControlWorkerGate(params: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    expectedParentTaskId: string;
    gate: AppControlWorkflowGate;
    result: "passed" | "not_required" | "changes_requested";
    evidence: string;
    requestId: string;
  }): Promise<OrvletTaskMeta>;

  /** Archived task, Make it hidden from the default task list */
  archiveTask(params: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
  }): Promise<OrvletTaskMeta>;

  /** Cancel archives task, Make it back to the default task list */
  unarchiveTask(params: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
  }): Promise<OrvletTaskMeta>;

  /** Based on source task The session configuration creates a new empty branch for re-editing a user input. */
  branchTaskFromPrompt(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    sourceTaskId: string;
  }): Promise<OrvletTaskCreateResult>;

  /** Move an idle saved task through its runtime owner, then relocate the derived index. */
  moveTaskWorkspace(params: import("@orvlet/shared/task-workspace-move").TaskWorkspaceMoveParams): Promise<OrvletTaskMeta>;

  /**
   * Row #1836: move one or several idle saved local tasks to an open local project by rebinding
   * project metadata atomically without moving directories on disk, coalescing workspace events.
   */
  moveTasksWorkspace(
    params: import("@orvlet/shared/task-workspace-move").TaskWorkspaceBulkMoveParams,
  ): Promise<OrvletTaskBulkMoveResult>;

  // ---- App control (specs/app-control-tools.md) ----

  /**
   * The window's answer to an app control command it received as a workspace event. Returns false
   * when this Host has no pending command of that workspace with that id.
   */
  completeAppControlCommand(params: AppControlCommandResult): Promise<boolean>;

  // ---- Task annotations (specs/session-chapters.md, specs/suggested-tasks.md) ----

  /** Pinned chapters and suggested tasks the Host stores with this task. */
  listTaskAnnotations(params: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
  }): Promise<{ chapterPins: ChapterPinRecord[]; suggestions: SuggestedTaskRecord[] }>;

  /** Pins a message of the task as a chapter; `title: null` unpins it. */
  setTaskChapterPin(params: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    rowKey: string;
    title: string | null;
  }): Promise<void>;

  /**
   * The provider's accounts and the account this task uses for it
   * (specs/provider-account-switcher.md, "Per-task account").
   */
  getTaskProviderAccount(params: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    providerId: string;
  }): Promise<TaskProviderAccountView>;

  /** Chooses the task's own account for the provider; `accountId: null` follows the active account. */
  setTaskProviderAccount(params: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    providerId: string;
    accountId: string | null;
  }): Promise<TaskProviderAccountView>;

  /**
   * The user's Start task or Dismiss on a suggestion. Only an open suggestion changes; the result
   * says whether it was already closed or does not exist.
   */
  closeTaskSuggestion(params: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    suggestionId: string;
    status: "started" | "dismissed";
    startedTaskId?: string;
  }): Promise<"closed" | "already_closed" | "not_found">;

  // ---- The flow incident ----

  /** subscribe to the specified task Updates of the current ( ProxyChannel The dynamic event */
  onDynamicStreamEvent(taskId: string): Event<OrvletStreamEvent>;

  /**
   * subscribe to the specified task The final result ( succeeded / failed / stopped).
   * Based on task index Often opened session Subscribe, not dependent renderer Are you watching it? task,
   * Therefore, the backward shipping (such as a fixed-time task) can also be reliable to get the final automation_runs.outcome.
   */
  onDynamicTaskTerminalOutcome(taskId: string): Event<OrvletTaskTerminalOutcome>;

  /**
   * subscribe to the specified task The entrance reaches the boundary. sendPrompt Returning to the remote ACK, cannot be judged by it Agent is free;
   * Host runtime Recycling must wait for this event, to avoid closing workspace The interruption is still running Agent.
   */
  onDynamicTaskReady(taskId: string): Event<OrvletTaskReadyOutcome>;

  /** subscribe to the specified workspace + task Updates are used to avoid taskId by trans workspace The stream. */
  onDynamicTaskEvent(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskId: string;
    clientId?: string;
    deliveryKind?: "continuous" | "replayable" | "mixed";
  }): Event<OrvletStreamEvent>;

  /**
   * Subscribe to workspace Level alarm notification (such as preheating phase) Agent to push slash commands, configOptions).
   * covered task the gap before creation, UI After receipt, the toolbar and command lists for the draft mode can be updated in real time.
   * Name followed ProxyChannel of onDynamic The previous agreement, to RPC The agent automatically identifies as a dynamic event.
   */
  onDynamicWorkspaceEvent(
    workspace: string | OrvletWorkspaceEventSubscriptionParams,
  ): Event<OrvletWorkspaceEvent>;

  /** The overall mistake */
  onError: Event<OrvletError>;
}

export interface OrvletTaskBulkMoveMovedItem {
  taskId: string;
  source: import("@orvlet/shared/task-workspace-move").TaskMoveWorkspace;
  meta: OrvletTaskMeta;
}

export interface OrvletTaskBulkMoveResult {
  destination: import("@orvlet/shared/task-workspace-move").TaskMoveWorkspace;
  moved: OrvletTaskBulkMoveMovedItem[];
  skipped: import("@orvlet/shared/task-workspace-move").TaskWorkspaceBulkMoveSkipped[];
  failed: import("@orvlet/shared/task-workspace-move").TaskWorkspaceBulkMoveFailure[];
}

export const IOrvletTaskService = createServiceDescriptor<IOrvletTaskService>(
  ServiceChannels.OrvletTask,
);
