/* eslint-disable max-lines -- the v4 task index consumption, snapshot upsert and workspace broadcasting must share the same closed state. */
import { isLocalRuntimeObserver } from "./localRuntimePeerRouting.js";
import { createLocalTaskMembership, type MembershipTransport } from "./localTaskMembership.js";
import { projectMcpMilestones, type PublishMcpMilestone } from "../mcp-events/projectMilestones.js";
import { buildSearchableTextFromSnapshot } from "./taskSearchableText.js";
import { collectCreatedPullRequests, type PullRequestLink } from "@orvlet/shared/pull-request-reference";
import { readWorkspaceGitBranchCached } from "#src/git/workspaceBranchReader.js";
import type { TaskOutputStore } from "#src/task-outputs/taskOutputStore.js";
import { repairSubagentTaskIndex } from "#src/orvlet-agent/repairSubagentTaskIndex.js";
import {
  deriveOrvletTaskStatusFromSessionSnapshot,
  generateTraceId,
  isOrvletGoalContinuationReminderText,
  isOrvletModelOnlySyntheticUserMessage,
  resolveWorkspaceKey,
  isRemoteWorkspaceIdentity,
  resolveOrvletVisibleSessionTitle,
  ORVLET_AGENT_PROVIDER_NOT_READY_CODE,
  ORVLET_AGENT_PROVIDER,
  type OrvletTaskGoal,
  type OrvletTaskMode,
  type OrvletTaskMeta,
  type OrvletSessionMode,
  type OrvletSessionStateSnapshot,
  type OrvletWorkspaceEvent,
  type OrvletWorkspaceTaskListChanged,
} from "@orvlet/shared";
import {
  PROTOCOL_V4_LIMITS,
  isListedSessionSummary,
  sessionsIndexTopic,
  sessionsIndexTopicFrameSchema,
  workspaceConfigTopic,
  workspaceConfigTopicFrameSchema,
  TopicWireFrameAssembler,
  type SessionPhase,
  type SessionSummary,
  type SessionsIndexTopicFrame,
  type SessionsIndexTopicWireCandidate,
  type V4SessionsIndexSubscribeResult,
  type V4WorkspaceConfigSubscribeResult,
  type WorkspaceConfigTopicFrame,
  type WorkspaceConfigTopicWireCandidate,
} from "@orvlet/shared/orvlet-protocol-v4";
import { Emitter, type Event, type IDisposable } from "@orvlet/rpc";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import { TaskIndexRepo } from "#src/session/taskIndexRepo.js";
import type { OrvletWorkspaceEventSubscriptionParams } from "#src/session/orvletTaskListTypes.js";
import type {
  IOrvletAgentService,
  OrvletAgentSessionTarget,
  OrvletAgentWorkspaceTarget,
} from "./orvletAgent.js";
import { ORVLET_AGENT_RUNTIME_UNAVAILABLE_CODE } from "./orvletAgent.js";
import { formatTaskMetaModelSelectionFromSnapshot } from "./orvletConfigOptions.js";

const logger = createServiceLogger("orvlet-task-index-syncer");

/** v4 subscribes by connectionId scope: distinct from the renderer-side topic generations (re-subscribe replaces). */
const TASK_INDEX_SUBSCRIBER_SCOPE = "task-index";
const MAX_PENDING_TOPIC_FRAMES = 1_024;
const MAX_PENDING_TOPIC_BYTES = 32 * 1024 * 1024;
const INITIAL_BASELINE_SEED_BATCH_SIZE = 64;
const PROVIDER_NOT_READY_RETRY_MS = 5_000;
const TOPIC_SUBSCRIBE_WARN_INTERVAL_MS = 60_000;

type TopicSubscribeReason =
  | "initial"
  | "runtime-restart"
  | "snapshot-recovery-gap"
  | "recovery-frame-timeout"
  | "resync-ack-mismatch"
  | "resync-failed"
  | "force-recovery-gap"
  | "pre-ack-overflow"
  | "provider-not-ready-wait"
  | "retry";
type TopicRetryKind = "provider-not-ready" | "transient";
type TaskIndexTopicKind = "sessions-index" | "workspace-config";

type WorkspaceEventInput = string | OrvletWorkspaceEventSubscriptionParams;

interface WorkspaceBroadcastTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId?: string;
}

export interface OrvletTaskIndexTerminalEvent {
  /** Identity from the persisted owner turn, never inferred from the latest local input. */
  actionTurn?: SessionSummary["actionTurn"];
  target: OrvletAgentSessionTarget;
  /** v4 final phase display: completedSuccess/completedInterrupted → turn.completed; error → turn.failed. */
  kind: "turn.completed" | "turn.failed";
  /** The v4 phase that ended the turn (e.g. completedSuccess, completedInterrupted, error). */
  phase?: SessionSummary["phase"];
}

export interface OrvletTaskIndexReadyEvent {
  target: OrvletAgentSessionTarget;
  /** v4 final phase: the agent's following entry can be accepted only after the ready boundary is received. */
  reason: "prompt_completed" | "prompt_failed";
}

export interface OrvletTaskIndexSyncer {
  /**
   * Establishes a v4 subscription for the specified workspace (sessions-index + workspace-config);
   * the CLI's session terminate/title/catalog updates flow down into the task index sqlite and the workspace broadcast.
   * Multiple calls for the same workspace create it only once.
   */
  ensureWorkspaceSubscription(target: OrvletAgentWorkspaceTarget): void;
  /**
   * Compatibility entry (old shadow-subscribe API form: session-dimension action signals are unified into
   * workspace-level v4 subscription). options.includeSnapshot is not consumed on the v4 path (the initial
   * sessions-index snapshot only silently replaces missing entries, it does not replay to the end/rebroadcast); the parameter is kept only for unmigrated callers.
   */
  ensureSessionSubscription(
    target: OrvletAgentSessionTarget,
    options?: {
      includeSnapshot?: boolean;
    },
  ): void;
  /**
   * Syncs one session snapshot to sqlite, and broadcasts workspace_task_list_changed.
   * On the desktop path, orvletSessionService uses this method in createSession/resumeSession/setModel
   * (the old write paths for send/steer/fork/compact/rewind have been removed; the write path is unified under
   * v4 commands + sessions-index/workspace events, and sqlite gets the latest title/updatedAt and triggers a UI list update).
   */
  syncSnapshotAndBroadcast(
    snapshot: OrvletSessionStateSnapshot,
    options: {
      modelOverride?: string;
      thoughtLevelOverride?: string;
      moveGroupedTaskToTop?: boolean;
      unreadSignal?: OrvletWorkspaceTaskListChanged["unreadSignal"];
      /**
       * Design change: must be recorded as task_model_changed (or quick view as task_status_changed);
       * such changes must not fall under task_meta_changed — the latter causes a whole-list
       * replacement and re-render when related UI fields change.
       */
      broadcastReason: OrvletWorkspaceTaskListChanged["reason"];
    },
  ): Promise<OrvletTaskMeta>;
  /**
   * Only updates the model records in the task index; it does not broadcast a history snapshot.
   * Before sending resume, the snapshot broadcast is closed to avoid the old terminal streaming UI being overwritten locally,
   * but sqlite still needs the model update from the deleted history model to the currently available model.
   */
  syncTaskModel(target: OrvletAgentSessionTarget, model: string): Promise<OrvletTaskMeta | null>;
  /**
   * Initiative once workspace_task_list_changed The radio.
   * to adapter and use: archive / rename / pin / delete Wait task The metadata will continue to be broadcast after the change.
   * Design Modification : reason I have a short amount of money ( task_meta_changed)All unreasonable launch points
   * Silence falls into UI The Most Important (The Most Important) membership and to be, yeah"Input box operation/task finalization
   * Provoking the left list repair"The root cause; the launch point must be clearly declared to change the category.
   */
  emitWorkspaceTaskListChanged(
    target: WorkspaceBroadcastTarget,
    meta: OrvletTaskMeta | undefined,
    reason: OrvletWorkspaceTaskListChanged["reason"],
    options?: Pick<OrvletWorkspaceTaskListChanged, "unreadSignal">,
  ): void;
  /**
   * Get the shared workspace emitter used by the adapter to fire non-task_list_changed
   * events (such as workspace_config_options_update). This way the adapter and syncer
   * share the same emitter, so subscribers only need to subscribe once to receive all events.
   */
  getWorkspaceEmitter(workspace: WorkspaceEventInput): Emitter<OrvletWorkspaceEvent>;
  /** Subscribe to workspace dimension events. adapter.onDynamicWorkspaceEvent dispatches directly here. */
  onDynamicWorkspaceEvent(workspace: WorkspaceEventInput): Event<OrvletWorkspaceEvent>;
  /**
   * Subscribe to the final session phase transitions observed by the v4 sessions-index.
   * This is not a UI stream; it only exposes internal status to the host runtime command queue and similar services.
   */
  onSessionTerminalEvent: Event<OrvletTaskIndexTerminalEvent>;
  /** A session's turn started (running after new, draft or a finished turn); see isTurnStartTransition. */
  onSessionTurnStarted: Event<{ target: OrvletAgentSessionTarget; title?: string }>;
  /**
   * Subscribe to the state after a session closes and the prompt is ready (phase entered completedSuccess/completedInterrupted/error).
   * The phone host command queue can only send the next boundary from this event as a continuation.
   */
  onSessionReadyEvent: Event<OrvletTaskIndexReadyEvent>;
  /** Release all v4 subscriptions and the workspace emitter; does not close the injected taskIndexRepo. */
  disposeAll(): void;
}

interface CreateOrvletTaskIndexSyncerOptions {
  localMembership?: MembershipTransport;
  agentService: IOrvletAgentService;
  taskIndexRepo: TaskIndexRepo;
  /** Task outputs (specs/present-deliverables.md): derived from the same snapshot after the row is written. */
  taskOutputStore?: Pick<TaskOutputStore, "syncFromTranscript">;
  /**
   * This Host is the remote workspace Host (desktop-attached remote): it runs the workspace's own
   * runtime, so a remote workspace identity is its local workspace and needs no desktop lease
   * (remoteSessionId), which only the desktop's routing carries.
   */
  ownsRemoteWorkspaces?: boolean;
  /** Ordered runtime facts for the environment process owner; never a renderer settlement command. */
  onActionTaskState?: (state: import("@orvlet/shared").EnvironmentActionTaskState) => void;
  publishMcpMilestone?: PublishMcpMilestone;
  onActionTaskInvalidated?: (target: OrvletAgentSessionTarget) => void;
  /**
   * Called when a task's set of created pull requests changes (specs/session-pull-request-links.md,
   * "Auto-archive"). The Host uses it to watch the pull request's end status. Failures are logged.
   */
  onTaskPullRequestsLinked?: (event: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    links: PullRequestLink[];
  }) => void | Promise<void>;
}

/** phase The final collection ( sessions-index of conflated The newly established settlement). */
function isTerminalPhase(phase: SessionPhase): boolean {
  return phase === "completedSuccess" || phase === "completedInterrupted" || phase === "error";
}

/**
 * A session began a turn: it is running now and was new, a draft or finished before
 * (specs/auto-commit.md uses it to record the working tree at the start of the turn).
 */
export function isTurnStartTransition(
  previous: Pick<SessionSummary, "phase"> | undefined,
  next: Pick<SessionSummary, "phase">,
): boolean {
  return next.phase === "running" && (previous === undefined || previous.phase === "draft" || isTerminalPhase(previous.phase));
}

function resolveTerminalUnreadSignal(
  summary: Pick<SessionSummary, "phase" | "goalStatus">,
): OrvletWorkspaceTaskListChanged["unreadSignal"] {
  if (summary.phase === "error") {
    return "background_terminal";
  }
  if (
    (summary.phase === "completedSuccess" || summary.phase === "completedInterrupted") &&
    (summary.goalStatus === undefined || summary.goalStatus === "verified")
  ) {
    return "background_terminal";
  }
  return undefined;
}

function taskStatusFromSummaryPhase(phase: SessionPhase): OrvletTaskMeta["status"] {
  switch (phase) {
    case "running":
    case "prewarming":
      return "running";
    case "completedSuccess":
      return "completed";
    case "completedInterrupted":
      // A stopped turn stays stopped (specs/lead-worker-orchestration.md).
      return "stopped";
    case "error":
      return "error";
    default:
      return undefined;
  }
}

export function buildBaselineMetaFromSummary(
  target: OrvletAgentWorkspaceTarget,
  summary: SessionSummary,
): OrvletTaskMeta {
  const status = taskStatusFromSummaryPhase(summary.phase);
  const activeSubagents =
    summary.activeSubagentCount !== undefined
      ? summary.activeSubagentCount
      : summary.activity?.subagentsRunning !== undefined && summary.activity.subagentsRunning > 0
        ? summary.activity.subagentsRunning
        : undefined;
  const isParked =
    summary.parkedOnSubagents === true ||
    (summary.parkedOnSubagents !== false &&
      summary.parkedOnSubagents !== undefined &&
      (activeSubagents ?? 0) > 0);

  return {
    taskId: summary.sessionId,
    traceId: generateTraceId(summary.sessionId),
    title: summary.title,
    ...(summary.titleSource === "custom" ? { titleOverridden: true } : {}),
    workspacePath: target.workspacePath,
    workspaceIdentity: target.workspaceIdentity,
    createdAt: summary.createdAt,
    updatedAt: summary.lastActivityAt,
    mode: "build",
    provider: ORVLET_AGENT_PROVIDER,
    ...(summary.origin ? { origin: summary.origin } : {}),
    ...(summary.parentSessionId ? { forkedFromTaskId: summary.parentSessionId } : {}),
    ...(status ? { status } : {}),
    ...(summary.providerBrand ? { providerBrand: summary.providerBrand } : {}),
    ...(summary.startupPhase ? { startupPhase: summary.startupPhase } : {}),
    ...(isParked
      ? { parkedOnSubagents: true }
      : summary.parkedOnSubagents !== undefined
        ? { parkedOnSubagents: summary.parkedOnSubagents }
        : {}),
    ...(activeSubagents !== undefined ? { activeSubagentCount: activeSubagents } : {}),
  };
}

interface WorkspaceIngestState {
  target: OrvletAgentWorkspaceTarget;
  /** Currently already attach of Agent runtime generation; null = dormant. */
  runtimeGeneration: number | null;
  /** A lost remote runtime owns no usable subscription or cleanup RPC route. */
  retiredAfterRuntimeUnavailable?: boolean;
  /** sessions-index the door (the door is the door) null = The subscription is under construction). */
  indexSubscriptionId: string | null;
  /** workspace-config Subscribe to Generation. */
  configSubscriptionId: string | null;
  /** Two of topic each of them; one topic Recovery is not allowed sibling The Late ACK Failure to. */
  indexSubscriptionGeneration: number;
  configSubscriptionGeneration: number;
  indexPending: PendingTopicFrames<SessionsIndexTopicWireCandidate> | null;
  configPending: PendingTopicFrames<WorkspaceConfigTopicWireCandidate> | null;
  /** each of topic Independent accounting has confirmed water level, cannot share one seq/epoch. */
  indexLogEpoch: string | null;
  indexSeq: number;
  configLogEpoch: string | null;
  configSeq: number;
  /** ACK Only proof admission; The first logical frame The Atomic apply Only then allowed to epoch/seq when resume base. */
  indexHasAppliedBase: boolean;
  configHasAppliedBase: boolean;
  indexRecovery: TopicRecoveryState | null;
  configRecovery: TopicRecoveryState | null;
  indexRecoveryGeneration: number;
  configRecoveryGeneration: number;
  /** runtime restart/Recovery RPC Temporary failure topic-local to escape, sibling Continue to live. */
  indexRetryTimer: ReturnType<typeof setTimeout> | null;
  configRetryTimer: ReturnType<typeof setTimeout> | null;
  indexRetryAttempt: number;
  configRetryAttempt: number;
  /** Continuous failure production warn Limit frequency; after successful subscription, it is empty to make the next new failure visible immediately. */
  indexLastWarnAt: number | null;
  configLastWarnAt: number | null;
  /** Summary baseline (session) terminal Migration/The title changes diff The basis). */
  summaries: Map<string, SessionSummary>;
  /** The first ( snapshot)Silence supplements the missing line, but does not return the historical final events or list broadcasts. */
  seeded: boolean;
  /** workspace grade frame emitter by trans runtime generation Stable, only one set is installed listener. */
  frameListenersInstalled: boolean;
  disposables: IDisposable[];
  indexAssembler: TopicWireFrameAssembler<SessionsIndexTopicFrame>;
  configAssembler: TopicWireFrameAssembler<WorkspaceConfigTopicFrame>;
  assemblyTimer: ReturnType<typeof setTimeout> | null;
}

type TopicDeliveryKind = "initial" | "online" | "recovery";

interface TopicRecoveryState {
  generation: number;
  subscriptionId: string;
  forceSnapshot: boolean;
  ackReceived: boolean;
  frameApplied: boolean;
  upgradeToSnapshot: boolean;
  postRecoveryGapPending: boolean;
  frameDeadline: ReturnType<typeof setTimeout> | null;
}

interface PendingTopicFrames<TFrame> {
  generation: number;
  frames: TFrame[];
  stagedBytes: number;
  recoveryNeeded: boolean;
}

export function createOrvletTaskIndexSyncer(
  options: CreateOrvletTaskIndexSyncerOptions,
): OrvletTaskIndexSyncer {
  const { agentService, taskIndexRepo, taskOutputStore } = options;
  // Lease rules for remote identities apply only on the desktop, which routes to another Host.
  const leasedRemote = (identity: string | undefined): boolean =>
    !options.ownsRemoteWorkspaces && isRemoteWorkspaceIdentity(identity?.trim() ?? "");
  // task index The incident is taken from the old agreement shadow Subscribe to ( session/subscribe +
  // session/event + state.updated) the whole move v4 ↓ — sessions-index topic provided
  // status(phase)/title/lastActivity of workspace grade conflated The latest,
  // workspace-config topic Provides the configuration directory hot updates; the original search index is phase At the end of the migration
  // Full source snapshot The Closed ( v4 There is no longer the command path op Drived by snapshot Synchronize the bottom).
  const workspaceIngests = new Map<string, WorkspaceIngestState>();
  // beforehand workspaceEmitters The private is adapter by RY, syncer Writing finished sqlite No broadcasting channels
  // UI Never received workspace_task_list_changed. the emitter mentioned above syncer, adapter to be transferred,
  // let adapter The path and desktop-continuous The route shares the same subscription and the event is no longer divided.
  const workspaceEmitters = new Map<string, Emitter<OrvletWorkspaceEvent>>();
  const membership = options.localMembership ? createLocalTaskMembership(options.localMembership) : undefined;
  const terminalEventEmitter = new Emitter<OrvletTaskIndexTerminalEvent>();
  const turnStartedEmitter = new Emitter<{ target: OrvletAgentSessionTarget; title?: string }>();
  const readyEventEmitter = new Emitter<OrvletTaskIndexReadyEvent>();
  let disposed = false;

  // The last set of pull request addresses reported per task, so a snapshot sync that changes nothing reports nothing.
  const reportedPullRequests = new Map<string, string>();
  /** Records the task's link set; true when this sync is the first to record it (or it changed). */
  const notifyPullRequestsLinked = (meta: OrvletTaskMeta, links: PullRequestLink[]): boolean => {
    const signature = links.map((link) => link.url).join("\n");
    const key = `${resolveWorkspaceKey(meta)}\u0000${meta.taskId}`;
    if (reportedPullRequests.get(key) === signature) return false;
    reportedPullRequests.set(key, signature);
    if (options.onTaskPullRequestsLinked) {
      void Promise.resolve().then(() => options.onTaskPullRequestsLinked?.({
        taskId: meta.taskId,
        workspacePath: meta.workspacePath,
        ...(meta.workspaceIdentity ? { workspaceIdentity: meta.workspaceIdentity } : {}),
        links,
      })).catch((error: unknown) => logger.warn(undefined, `Pull request link handler failed taskId=${meta.taskId}`, error));
    }
    return true;
  };

  const indexTopicFor = (state: WorkspaceIngestState) =>
    sessionsIndexTopic(resolveWorkspaceKey(state.target));
  const configTopicFor = (state: WorkspaceIngestState) =>
    workspaceConfigTopic(resolveWorkspaceKey(state.target));
  const isProviderNotReadyError = (error: unknown): boolean =>
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === ORVLET_AGENT_PROVIDER_NOT_READY_CODE;
  const isRuntimeUnavailableError = (error: unknown): boolean =>
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === ORVLET_AGENT_RUNTIME_UNAVAILABLE_CODE;
  const logTopicSubscribeFailure = (
    state: WorkspaceIngestState,
    topic: TaskIndexTopicKind,
    reason: TopicSubscribeReason,
    error: unknown,
    retryKind: TopicRetryKind,
  ): void => {
    const message = `task index ${topic} Subscribe failed reason=${reason} workspace=${state.target.workspacePath}`;
    if (retryKind === "provider-not-ready") {
      // The new user has not yet configured the model is normal waiting mode; each workspace The two topic If it continues warn,
      // It will create a log storm before the user performs any operation. debug in production The construction will not fall down.
      logger.debug(undefined, message, error);
      return;
    }

    const lastWarnAt = topic === "sessions-index" ? state.indexLastWarnAt : state.configLastWarnAt;
    const now = Date.now();
    if (lastWarnAt === null || now - lastWarnAt >= TOPIC_SUBSCRIBE_WARN_INTERVAL_MS) {
      if (topic === "sessions-index") state.indexLastWarnAt = now;
      else state.configLastWarnAt = now;
      logger.warn(undefined, message, error);
      return;
    }
    // High frequency re-test details are used only for local inspections and cannot be written in the production logs at the same level as the flow of messages.
    logger.debug(undefined, message, error);
  };
  const createPendingFrames = <TFrame>(generation: number): PendingTopicFrames<TFrame> => ({
    generation,
    frames: [],
    stagedBytes: 0,
    recoveryNeeded: false,
  });
  const discardPendingFrames = <TFrame>(pending: PendingTopicFrames<TFrame> | null): void => {
    if (!pending) return;
    pending.frames.length = 0;
    pending.stagedBytes = 0;
  };
  const frameBytes = (
    frame: SessionsIndexTopicWireCandidate | WorkspaceConfigTopicWireCandidate,
  ): number => new TextEncoder().encode(JSON.stringify(frame)).byteLength;
  const stagePendingFrame = <
    TFrame extends SessionsIndexTopicWireCandidate | WorkspaceConfigTopicWireCandidate,
  >(
    state: WorkspaceIngestState,
    kind: "sessions-index" | "workspace-config",
    pending: PendingTopicFrames<TFrame>,
    frame: TFrame,
  ): void => {
    if (pending.recoveryNeeded) return;
    const bytes = frameBytes(frame);
    if (
      bytes > MAX_PENDING_TOPIC_BYTES ||
      pending.frames.length + 1 > MAX_PENDING_TOPIC_FRAMES ||
      pending.stagedBytes + bytes > MAX_PENDING_TOPIC_BYTES
    ) {
      // ACK-only of initial notification will be Promise continuation Before the arrival. subscription before the creation
      // When the suspension of the cutting zone exceeds, it cannot be without the limit of the accumulation and it cannot be lost; at this time it is not obtained evidence base,
      // Signs need to be recovered, ACK Only after arrival topic Starting a new generation snapshot to subscribe.
      discardPendingFrames(pending);
      pending.recoveryNeeded = true;
      logger.warn(
        undefined,
        `task index ${kind} ACK staging overflow; recovery-needed workspace=${resolveWorkspaceKey(state.target)}`,
      );
      return;
    }
    pending.frames.push(frame);
    pending.stagedBytes += bytes;
  };
  const clearIndexPendingState = (state: WorkspaceIngestState): void => {
    discardPendingFrames(state.indexPending);
    state.indexPending = null;
    state.indexAssembler.clear();
  };
  const clearConfigPendingState = (state: WorkspaceIngestState): void => {
    discardPendingFrames(state.configPending);
    state.configPending = null;
    state.configAssembler.clear();
  };
  const clearPendingState = (state: WorkspaceIngestState): void => {
    clearIndexPendingState(state);
    clearConfigPendingState(state);
    if (state.assemblyTimer) clearTimeout(state.assemblyTimer);
    state.assemblyTimer = null;
  };
  const unsubscribeIndex = async (
    state: WorkspaceIngestState,
    subscriptionId: string,
  ): Promise<void> => {
    try {
      await agentService.unsubscribeSessionsIndexV4({
        ...state.target,
        subscriptionId,
        runtimePolicy: "existing-only",
      });
    } catch (error) {
      const disposed =
        error instanceof Error && /Orvlet Protocol client disposed/iu.test(error.message);
      logger[disposed ? "debug" : "warn"](
        undefined,
        `clean up task index sessions-index Subscribe failed workspace=${state.target.workspacePath}`,
        error,
      );
    }
  };
  const unsubscribeConfig = async (
    state: WorkspaceIngestState,
    subscriptionId: string,
  ): Promise<void> => {
    try {
      await agentService.unsubscribeWorkspaceConfigV4({
        ...state.target,
        subscriptionId,
        runtimePolicy: "existing-only",
      });
    } catch (error) {
      const disposed =
        error instanceof Error && /Orvlet Protocol client disposed/iu.test(error.message);
      logger[disposed ? "debug" : "warn"](
        undefined,
        `clean up task index workspace-config Subscribe failed workspace=${state.target.workspacePath}`,
        error,
      );
    }
  };
  const clearActiveSubscriptions = (state: WorkspaceIngestState): void => {
    const indexSubscriptionId = state.indexSubscriptionId;
    const configSubscriptionId = state.configSubscriptionId;
    for (const sessionId of state.summaries.keys()) options.onActionTaskInvalidated?.(sessionTargetFrom(state.target, sessionId));
    state.indexSubscriptionId = null;
    state.configSubscriptionId = null;
    if (indexSubscriptionId) void unsubscribeIndex(state, indexSubscriptionId);
    if (configSubscriptionId) void unsubscribeConfig(state, configSubscriptionId);
  };

  function getWorkspaceEmitter(workspace: WorkspaceEventInput): Emitter<OrvletWorkspaceEvent> {
    const key =
      typeof workspace === "string"
        ? workspace
        : resolveWorkspaceKey({
            workspacePath: workspace.workspacePath,
            workspaceIdentity: workspace.workspaceIdentity,
          });
    const existing = workspaceEmitters.get(key);
    if (existing) return existing;
    const emitter = new Emitter<OrvletWorkspaceEvent>();
    workspaceEmitters.set(key, emitter);
    const target = typeof workspace === "string"
      ? { workspacePath: workspace }
      : { workspacePath: workspace.workspacePath, workspaceIdentity: workspace.workspaceIdentity };
    // An invalidation has no task values or side effects, and never relays back.
    membership?.register(target, () => emitter.fire({
      type: "workspace_task_list_changed", ...target, reason: "task_meta_changed",
    }));
    return emitter;
  }

  function emitWorkspaceTaskListChanged(
    target: WorkspaceBroadcastTarget,
    taskMeta: OrvletTaskMeta | undefined,
    reason: OrvletWorkspaceTaskListChanged["reason"],
    options?: Pick<OrvletWorkspaceTaskListChanged, "unreadSignal">,
  ): void {
    // Check logs (left lists are updated with input box operations): confirm what operations are being performed task list by radio, reason What is.
    logger.debug(
      undefined,
      `[list-refresh-trace] emitWorkspaceTaskListChanged reason=${reason} taskId=${target.taskId ?? "-"} workspace=${target.workspacePath} hasMeta=${Boolean(taskMeta)}`,
    );
    getWorkspaceEmitter({
      workspacePath: target.workspacePath,
      workspaceIdentity: target.workspaceIdentity,
    }).fire({
      type: "workspace_task_list_changed",
      workspacePath: target.workspacePath,
      workspaceIdentity: target.workspaceIdentity,
      taskId: target.taskId,
      reason,
      ...(taskMeta ? { taskMeta } : {}),
      ...(options?.unreadSignal ? { unreadSignal: options.unreadSignal } : {}),
    });
    membership?.changed(target, reason);
  }

  async function resyncTaskIndexRowFromAgent(
    target: OrvletAgentSessionTarget,
    reason: string,
    options?: {
      moveGroupedTaskToTop?: boolean;
      unreadSignal?: OrvletWorkspaceTaskListChanged["unreadSignal"];
    },
  ): Promise<void> {
    try {
      // task-index The passive observer can only read the existing runtime. Called resumeSession
      // The next round of users prompt has been Core Re-accepted after materialize/resume the same session,
      // Forming a second life cycle writer; readSession(existing-only) retain complete snapshot
      // The indexing capacity, without pulling or changing at the same time runtime.
      const snapshot = await agentService.readSession({
        ...target,
        runtimePolicy: "existing-only",
      });
      // The resource is the state/Synchronized, not involved pin/archive/unread It is affiliated ( task_status_changed).
      await syncSnapshotAndBroadcast(snapshot, {
        ...(options?.unreadSignal ? { unreadSignal: options.unreadSignal } : {}),
        broadcastReason: "task_status_changed",
        moveGroupedTaskToTop: options?.moveGroupedTaskToTop,
      });
    } catch (error) {
      logger.warn(
        undefined,
        `Synchronization of source task index Failure reason=${reason} taskId=${target.sessionId}`,
        error,
      );
    }
  }

  function sessionTargetFrom(
    workspace: OrvletAgentWorkspaceTarget,
    sessionId: string,
  ): OrvletAgentSessionTarget {
    return {
      workspacePath: workspace.workspacePath,
      workspaceIdentity: workspace.workspaceIdentity,
      remoteSessionId: workspace.remoteSessionId,
      sessionId,
    };
  }

  function broadcastTargetFrom(target: OrvletAgentSessionTarget): WorkspaceBroadcastTarget {
    return {
      workspacePath: target.workspacePath,
      workspaceIdentity: target.workspaceIdentity,
      taskId: target.sessionId,
    };
  }

  /** Sessions whose turn ended while background work still ran: their unread signal is not fired yet. */
  const heldUnreadSessions = new Set<string>();

  function emitTerminalAndReady(target: OrvletAgentSessionTarget, summary: SessionSummary): void {
    const phase = summary.phase;
    const failed = phase === "error";
    // Order to keep the old agreement: First turn The end (the current) input), again prompt ready (Leave the next one).
    terminalEventEmitter.fire({
      target,
      actionTurn: summary.actionTurn,
      kind: failed ? "turn.failed" : "turn.completed",
      phase,
    });
    readyEventEmitter.fire({
      target,
      reason: failed ? "prompt_failed" : "prompt_completed",
    });
  }

  /** phase The final migration → sqlite status and accumulate + Broadcasting + Return to the original index. */
  function applyTerminalTransition(
    target: OrvletAgentSessionTarget,
    summary: SessionSummary,
    options?: { moveGroupedTaskToTop?: boolean; holdUnread?: boolean },
  ): void {
    emitTerminalAndReady(target, summary);
    const failed = summary.phase === "error";
    // A turn that ended while background commands or subagents still run is still "working": its unread
    // signal is held until that work ends (specs/notification-center.md, "Background work holds the terminal edge").
    const unreadSignal = options?.holdUnread ? undefined : resolveTerminalUnreadSignal(summary);
    logger.debug(undefined, "task Unread the judgment", {
      goalStatus: summary.goalStatus ?? null,
      phase: summary.phase,
      taskId: target.sessionId,
      unreadSignal: unreadSignal ?? null,
    });
    const updatedAt = Date.now();
    void taskIndexRepo
      .applyAgentPatch({
        workspacePath: target.workspacePath,
        workspaceIdentity: target.workspaceIdentity,
        taskId: target.sessionId,
        // error of lastError Details are not sessions-index In the summary, leave to the following source snapshot
        // Authority of the Authority ( patch not carrying lastError Key to = retain the current value); completed The old language is empty.
        // A stopped turn is persisted as `stopped`, so a relaunch and app-control worker lists do
        // not report it as completed (specs/lead-worker-orchestration.md).
        patch: failed
          ? { status: "error", updatedAt }
          : summary.phase === "completedInterrupted"
            ? { status: "stopped", lastError: undefined, updatedAt }
            : { status: "completed", lastError: undefined, updatedAt },
      })
      .then((meta) => {
        if (meta) {
          // Only updated before sqlite Not broadcasting UI to listen workspace_task_list_changed not received notifications,
          // causes spinner Not to disappear, updatedAt The order is not updated. add a broadcast to make the list shrinking.
          // The end-income is status Changes must be used task_status_changed;
          // The department was missing task_meta_changed, Every time turn It will be complete bump membership
          // Version number, all list instances are re-trained, appearing as"Finish the left list".
          emitWorkspaceTaskListChanged(
            broadcastTargetFrom(target),
            meta,
            "task_status_changed",
            unreadSignal ? { unreadSignal } : undefined,
          );
        }
        // Finally read full snapshot: v4 The order path ( createSession/sendText go to v4/command)
        // not passed orvletSessionService of op Driving snapshot Sync, row missing/The original search/lastError
        // All of them are here; readSession(existing-only) read-only runtime, Not recovering session.
        void resyncTaskIndexRowFromAgent(target, failed ? "phase.error" : "phase.completed", {
          moveGroupedTaskToTop: options?.moveGroupedTaskToTop,
          // patch It is not broadcast afterwards snapshot The resource is produced again to complete the reminder;
          // When the lack is the same signal Delivered to the resource result, guarantees the reminders not to be lost or repeated.
          ...(meta || !unreadSignal ? {} : { unreadSignal }),
        });
      })
      .catch((error) => {
        logger.warn(
          undefined,
          `synchronous v4 phase Finally to task index failed taskId=${target.sessionId}`,
          error,
        );
      });
  }

  function clearCompletedOnNextTurn(target: OrvletAgentSessionTarget): void {
    void taskIndexRepo
      .clearTaskCompleted({
        workspacePath: target.workspacePath,
        workspaceIdentity: target.workspaceIdentity,
        taskId: target.sessionId,
      })
      .then((meta) => {
        if (meta) emitWorkspaceTaskListChanged(broadcastTargetFrom(target), meta, "task_meta_changed");
      })
      .catch((error: unknown) => {
        logger.warn(undefined, `Clearing the done flag failed taskId=${target.sessionId}`, error);
      });
  }

  /** The title changes → sqlite title patch; Lack of source snapshot (The old first_input The word). */
  function applyTitleChange(target: OrvletAgentSessionTarget, title: string): void {
    const updatedAt = Date.now();
    void taskIndexRepo
      .applyAgentPatch({
        workspacePath: target.workspacePath,
        workspaceIdentity: target.workspaceIdentity,
        taskId: target.sessionId,
        patch: { title, updatedAt },
      })
      .then((meta) => {
        if (meta) {
          // Change of title (first post)/Automatic title generated) is not related to attributions and each task must be performed,
          // with exclusive reason, Avoid every start/The headline of the title is all over membership to regain.
          emitWorkspaceTaskListChanged(broadcastTargetFrom(target), meta, "task_title_changed");
        } else {
          // draft session No pre-called position; first title (Old) first_input)Before any
          // snapshot upsert Completely at arrival snapshot Avoid the dependence of emptiness session occupation of place.
          // v4 createSession not passed orvletSessionService.createSession; The first title arrived
          // task index It is not yet possible, indicating that this is the first time the new meeting is closed. the source must be written simultaneously grouped The top smallest
          // sort_order, Otherwise, the disorder nodes will be added by the client to the end of the list.
          void resyncTaskIndexRowFromAgent(target, "meta.titleUpdated", {
            moveGroupedTaskToTop: true,
          });
        }
      })
      .catch((error) => {
        logger.warn(
          undefined,
          `synchronous v4 The title changed task index failed taskId=${target.sessionId}`,
          error,
        );
      });
  }

  function observeActionSummary(target: OrvletAgentSessionTarget, next: SessionSummary): void {
    if (!isListedSessionSummary(next) || !next.actionTurn) { options.onActionTaskInvalidated?.(target); return; }
    if (next.actionTurn) options.onActionTaskState?.({
      workspacePath: target.workspacePath,
      workspaceIdentity: target.workspaceIdentity,
      remoteSessionId: target.remoteSessionId,
      taskId: target.sessionId,
      turnId: next.actionTurn.turnId,
      turnSequence: next.actionTurn.sequence,
      settled: next.actionTurn.settled && isTerminalPhase(next.phase) && !next.hasBackgroundWork && !next.hasQueuedInput,
    });
  }

  /** The Single summary The Basic Line diff: draft to jump; terminal Migration/The title changes each of them. */
  function processSummary(
    state: WorkspaceIngestState,
    previous: SessionSummary | undefined,
    next: SessionSummary,
    _deliveryKind: TopicDeliveryKind,
  ): void {
    state.summaries.set(next.sessionId, next);
    observeActionSummary(sessionTargetFrom(state.target, next.sessionId), next);
    // An unsent draft is memory only and never enters the task index. A draft holding submitted
    // input in its durable queue (worktree setup not ready) is a task (specs/worktrees.md).
    if (!isListedSessionSummary(next)) {
      return;
    }
    const target = sessionTargetFrom(state.target, next.sessionId);
    if (isTurnStartTransition(previous, next)) turnStartedEmitter.fire({ target, title: next.title });
    const becameVisibleTask = previous === undefined || !isListedSessionSummary(previous);
    // The final migration = In the baseline, the real observation of the non-final → terminal. No baseline session (cold recovery) hydration,
    // History that emerges after staggering down is not going back; active session first running/prewarming
    // to the base line ( gateway Every incident is fan-out), Do not miss the real receipt.
    // The task's next turn started: the user's done flag no longer holds (specs/task-quick-actions.md §3).
    if (previous !== undefined && isTerminalPhase(previous.phase) && next.phase === "running") {
      clearCompletedOnNextTurn(target);
    }
    const becameTerminal =
      previous !== undefined && !isTerminalPhase(previous.phase) && isTerminalPhase(next.phase);
    if (becameTerminal) {
      const hold = next.hasBackgroundWork === true;
      if (hold) heldUnreadSessions.add(next.sessionId);
      applyTerminalTransition(target, next, {
        moveGroupedTaskToTop: becameVisibleTask,
        holdUnread: hold,
      });
      return;
    }
    if (heldUnreadSessions.has(next.sessionId)) {
      if (!isTerminalPhase(next.phase)) {
        heldUnreadSessions.delete(next.sessionId);
      } else if (next.hasBackgroundWork !== true) {
        // The background work ended: the held unread signal fires now.
        heldUnreadSessions.delete(next.sessionId);
        const unreadSignal = resolveTerminalUnreadSignal(next);
        if (unreadSignal) void resyncTaskIndexRowFromAgent(target, "background.ended", { unreadSignal });
      }
    }
    if (becameVisibleTask) {
      // v4 Preheating session from draft to increase, or online delta The first new appears session The time,
      // not passed orvletSessionService.createSession. Here is the first and non-dependent new task boundary of the title timeline;
      // Write the source immediately task Go and grouped root The smallest sort_order, Avoid the disorder nodes falling to the end.
      void resyncTaskIndexRowFromAgent(target, "session.became-visible", {
        moveGroupedTaskToTop: true,
      });
      return;
    }
    const title = next.title.trim();
    if (title && (previous === undefined || previous.title !== next.title)) {
      applyTitleChange(target, title);
    }
    const startupOrSubagentChanged =
      previous !== undefined &&
      (previous.providerBrand !== next.providerBrand ||
        previous.startupPhase !== next.startupPhase ||
        previous.parkedOnSubagents !== next.parkedOnSubagents ||
        previous.activeSubagentCount !== next.activeSubagentCount);
    if (startupOrSubagentChanged) {
      const activeSubagents =
        next.activeSubagentCount !== undefined
          ? next.activeSubagentCount
          : next.activity?.subagentsRunning !== undefined && next.activity.subagentsRunning > 0
            ? next.activity.subagentsRunning
            : undefined;
      const isParked =
        next.parkedOnSubagents === true ||
        (next.parkedOnSubagents !== false && next.parkedOnSubagents !== undefined && (activeSubagents ?? 0) > 0);
      void taskIndexRepo
        .applyAgentPatch({
          workspacePath: target.workspacePath,
          workspaceIdentity: target.workspaceIdentity,
          taskId: target.sessionId,
          patch: {
            updatedAt: Date.now(),
            providerBrand: next.providerBrand,
            startupPhase: next.startupPhase,
            parkedOnSubagents: isParked ? true : next.parkedOnSubagents,
            activeSubagentCount: activeSubagents,
          },
        })
        .then((meta) => {
          if (meta) {
            emitWorkspaceTaskListChanged(broadcastTargetFrom(target), meta, "task_meta_changed");
          }
        })
        .catch((error) => {
          logger.warn(
            undefined,
            `synchronous v4 startup/subagent change to task index failed taskId=${target.sessionId}`,
            error,
          );
        });
    }
  }

  async function seedMissingRowsFromInitialSnapshot(
    state: WorkspaceIngestState,
    summaries: Iterable<SessionSummary>,
  ): Promise<void> {
    const candidates = [...summaries].filter((summary) => isListedSessionSummary(summary));
    if (candidates.length === 0) return;
    // pure V4 UI not passed orvletSessionService.initializeWorkspace; If you put the first
    // When it’s already sqlite The silent base line of stock, the remote new library will always be 0 It is only atoms
    // insert-if-missing, No broadcast, no return to the historical end status, no cover of the state of the product shell; the following opening/
    // When receipt is complete snapshot Added model, Authority fields such as original search.
    // Disaster prevention and protection: history session may be many, not create equivalents at once Promise The occupation host The cycle of events.
    // Fixed small sets of times of writing; Failure summarizes only one production log, avoiding session errors to re-create the log storm.
    let failedCount = 0;
    let firstError: unknown;
    for (let offset = 0; offset < candidates.length; offset += INITIAL_BASELINE_SEED_BATCH_SIZE) {
      const batch = candidates.slice(offset, offset + INITIAL_BASELINE_SEED_BATCH_SIZE);
      const results = await Promise.allSettled(
        batch.map((summary) =>
          taskIndexRepo.seedTaskMetaIfMissing(buildBaselineMetaFromSummary(state.target, summary)),
        ),
      );
      for (const result of results) {
        if (result.status === "rejected") {
          failedCount += 1;
          firstError ??= result.reason;
        }
      }
    }
    if (failedCount > 0) {
      logger.warn(
        undefined,
        `first sessions-index The line is completed task index failed workspace=${resolveWorkspaceKey(state.target)} failed=${failedCount} total=${candidates.length}`,
        firstError,
      );
    }
  }

  function deliveryKindOf(event: unknown): TopicDeliveryKind {
    const deliveryKind = (event as { deliveryKind?: unknown }).deliveryKind;
    return deliveryKind === "initial" || deliveryKind === "recovery" ? deliveryKind : "online";
  }

  function faultDeliveryKindOf(event: unknown): TopicDeliveryKind | undefined {
    const deliveryKind = (event as { fault?: { deliveryKind?: unknown } }).fault?.deliveryKind;
    return deliveryKind === "initial" || deliveryKind === "online" || deliveryKind === "recovery"
      ? deliveryKind
      : undefined;
  }

  function isLiveState(state: WorkspaceIngestState): boolean {
    return !disposed && workspaceIngests.get(resolveWorkspaceKey(state.target)) === state;
  }

  function clearRecoveryDeadline(recovery: TopicRecoveryState | null): void {
    if (!recovery?.frameDeadline) return;
    clearTimeout(recovery.frameDeadline);
    recovery.frameDeadline = null;
  }

  function discardIndexRecovery(state: WorkspaceIngestState): void {
    clearRecoveryDeadline(state.indexRecovery);
    state.indexRecovery = null;
  }

  function discardConfigRecovery(state: WorkspaceIngestState): void {
    clearRecoveryDeadline(state.configRecovery);
    state.configRecovery = null;
  }

  function settleIndexRecovery(state: WorkspaceIngestState, recovery: TopicRecoveryState): void {
    if (state.indexRecovery !== recovery || !recovery.ackReceived) return;
    if (recovery.upgradeToSnapshot) {
      discardIndexRecovery(state);
      if (recovery.forceSnapshot) void subscribeIndexTopic(state, "snapshot-recovery-gap", true);
      else requestIndexRecovery(state, true);
      return;
    }
    if (recovery.frameApplied) {
      const followup = recovery.postRecoveryGapPending;
      discardIndexRecovery(state);
      if (followup) requestIndexRecovery(state, false);
      return;
    }
    if (recovery.frameDeadline) return;
    recovery.frameDeadline = setTimeout(() => {
      recovery.frameDeadline = null;
      if (!isLiveState(state) || state.indexRecovery !== recovery || recovery.frameApplied) return;
      discardIndexRecovery(state);
      if (!recovery.forceSnapshot) requestIndexRecovery(state, true);
      else void subscribeIndexTopic(state, "recovery-frame-timeout", true);
    }, PROTOCOL_V4_LIMITS.logicalFrameAssemblyTimeoutMs);
    recovery.frameDeadline.unref?.();
  }

  function settleConfigRecovery(state: WorkspaceIngestState, recovery: TopicRecoveryState): void {
    if (state.configRecovery !== recovery || !recovery.ackReceived) return;
    if (recovery.upgradeToSnapshot) {
      discardConfigRecovery(state);
      if (recovery.forceSnapshot) void subscribeConfigTopic(state, "snapshot-recovery-gap", true);
      else requestConfigRecovery(state, true);
      return;
    }
    if (recovery.frameApplied) {
      const followup = recovery.postRecoveryGapPending;
      discardConfigRecovery(state);
      if (followup) requestConfigRecovery(state, false);
      return;
    }
    if (recovery.frameDeadline) return;
    recovery.frameDeadline = setTimeout(() => {
      recovery.frameDeadline = null;
      if (!isLiveState(state) || state.configRecovery !== recovery || recovery.frameApplied) return;
      discardConfigRecovery(state);
      if (!recovery.forceSnapshot) requestConfigRecovery(state, true);
      else void subscribeConfigTopic(state, "recovery-frame-timeout", true);
    }, PROTOCOL_V4_LIMITS.logicalFrameAssemblyTimeoutMs);
    recovery.frameDeadline.unref?.();
  }

  function completeIndexRecoveryFrame(
    state: WorkspaceIngestState,
    deliveryKind: TopicDeliveryKind,
  ): void {
    if (deliveryKind !== "recovery" || !state.indexRecovery) return;
    state.indexRecovery.frameApplied = true;
    settleIndexRecovery(state, state.indexRecovery);
  }

  function completeConfigRecoveryFrame(
    state: WorkspaceIngestState,
    deliveryKind: TopicDeliveryKind,
  ): void {
    if (deliveryKind !== "recovery" || !state.configRecovery) return;
    state.configRecovery.frameApplied = true;
    settleConfigRecovery(state, state.configRecovery);
  }

  function requestIndexRecovery(state: WorkspaceIngestState, forceSnapshot = false): void {
    const subscriptionId = state.indexSubscriptionId;
    if (!subscriptionId || !isLiveState(state)) return;
    const active = state.indexRecovery;
    if (active) {
      if (forceSnapshot && !active.forceSnapshot) {
        active.upgradeToSnapshot = true;
        settleIndexRecovery(state, active);
      }
      return;
    }
    const effectiveForceSnapshot =
      forceSnapshot || !state.indexHasAppliedBase || state.indexLogEpoch === null;
    const recovery: TopicRecoveryState = {
      generation: ++state.indexRecoveryGeneration,
      subscriptionId,
      forceSnapshot: effectiveForceSnapshot,
      ackReceived: false,
      frameApplied: false,
      upgradeToSnapshot: false,
      postRecoveryGapPending: false,
      frameDeadline: null,
    };
    state.indexRecovery = recovery;
    const base = effectiveForceSnapshot
      ? null
      : { logEpoch: state.indexLogEpoch!, seq: state.indexSeq };
    void agentService
      .resyncSessionsIndexV4({
        ...state.target,
        subscriptionId,
        base,
        runtimePolicy: "existing-only",
        ...(effectiveForceSnapshot ? { forceSnapshot: true } : {}),
      })
      .then((result) => {
        if (!isLiveState(state) || state.indexRecovery !== recovery) return;
        if (
          state.indexSubscriptionId !== subscriptionId ||
          result.ack.subscriptionId !== subscriptionId
        ) {
          discardIndexRecovery(state);
          void subscribeIndexTopic(state, "resync-ack-mismatch", true);
          return;
        }
        recovery.ackReceived = true;
        recovery.forceSnapshot ||= result.ack.mode === "snapshot";
        settleIndexRecovery(state, recovery);
      })
      .catch((error) => {
        if (!isLiveState(state) || state.indexRecovery !== recovery) return;
        discardIndexRecovery(state);
        logger.warn(
          undefined,
          `task index sessions-index resync Failure to replace fresh subscriptions workspace=${state.target.workspacePath}`,
          error,
        );
        void subscribeIndexTopic(state, "resync-failed", true);
      });
  }

  function requestConfigRecovery(state: WorkspaceIngestState, forceSnapshot = false): void {
    const subscriptionId = state.configSubscriptionId;
    if (!subscriptionId || !isLiveState(state)) return;
    const active = state.configRecovery;
    if (active) {
      if (forceSnapshot && !active.forceSnapshot) {
        active.upgradeToSnapshot = true;
        settleConfigRecovery(state, active);
      }
      return;
    }
    const effectiveForceSnapshot =
      forceSnapshot || !state.configHasAppliedBase || state.configLogEpoch === null;
    const recovery: TopicRecoveryState = {
      generation: ++state.configRecoveryGeneration,
      subscriptionId,
      forceSnapshot: effectiveForceSnapshot,
      ackReceived: false,
      frameApplied: false,
      upgradeToSnapshot: false,
      postRecoveryGapPending: false,
      frameDeadline: null,
    };
    state.configRecovery = recovery;
    const base = effectiveForceSnapshot
      ? null
      : { logEpoch: state.configLogEpoch!, seq: state.configSeq };
    void agentService
      .resyncWorkspaceConfigV4({
        ...state.target,
        subscriptionId,
        base,
        runtimePolicy: "existing-only",
        ...(effectiveForceSnapshot ? { forceSnapshot: true } : {}),
      })
      .then((result) => {
        if (!isLiveState(state) || state.configRecovery !== recovery) return;
        if (
          state.configSubscriptionId !== subscriptionId ||
          result.ack.subscriptionId !== subscriptionId
        ) {
          discardConfigRecovery(state);
          void subscribeConfigTopic(state, "resync-ack-mismatch", true);
          return;
        }
        recovery.ackReceived = true;
        recovery.forceSnapshot ||= result.ack.mode === "snapshot";
        settleConfigRecovery(state, recovery);
      })
      .catch((error) => {
        if (!isLiveState(state) || state.configRecovery !== recovery) return;
        discardConfigRecovery(state);
        logger.warn(
          undefined,
          `task index workspace-config resync Failure to replace fresh subscriptions workspace=${state.target.workspacePath}`,
          error,
        );
        void subscribeConfigTopic(state, "resync-failed", true);
      });
  }

  function handleIndexGap(state: WorkspaceIngestState, deliveryKind: TopicDeliveryKind): void {
    if (deliveryKind === "recovery") {
      const recovery = state.indexRecovery;
      if (!recovery) return;
      if (recovery.forceSnapshot) {
        // forced snapshot The present document is disclosed same-sub It’s not proven
        // I can’t keep guessing the match, change it topic The New Generation snapshot to subscribe.
        discardIndexRecovery(state);
        void subscribeIndexTopic(state, "force-recovery-gap", true);
      } else {
        requestIndexRecovery(state, true);
      }
      return;
    }
    requestIndexRecovery(state);
  }

  function handleConfigGap(state: WorkspaceIngestState, deliveryKind: TopicDeliveryKind): void {
    if (deliveryKind === "recovery") {
      const recovery = state.configRecovery;
      if (!recovery) return;
      if (recovery.forceSnapshot) {
        discardConfigRecovery(state);
        void subscribeConfigTopic(state, "force-recovery-gap", true);
      } else {
        requestConfigRecovery(state, true);
      }
      return;
    }
    requestConfigRecovery(state);
  }

  function applySessionsIndexFrame(
    state: WorkspaceIngestState,
    frame: SessionsIndexTopicFrame,
    deliveryKind: TopicDeliveryKind,
  ): void {
    if (disposed) return;
    if (deliveryKind === "online" && state.indexRecovery && frame.payload.kind === "deltas") {
      if (state.indexRecovery.frameApplied && frame.toSeq > state.indexSeq) {
        state.indexRecovery.postRecoveryGapPending = true;
      }
      return;
    }
    if (frame.payload.kind === "snapshot") {
      if (deliveryKind === "online" && state.indexHasAppliedBase && frame.toSeq <= state.indexSeq) {
        return;
      }
      state.indexLogEpoch = frame.payload.snapshot.logEpoch;
      state.indexSeq = frame.toSeq;
      state.indexHasAppliedBase = true;
      const nextSummaries = new Map<string, SessionSummary>();
      for (const summary of frame.payload.snapshot.sessions) {
        nextSummaries.set(summary.sessionId, summary);
      }
      if (!state.seeded) {
        // The first = Silent base line: not returning the historical terminal, not broadcasting lists; only atomic filling missing line,
        // Preventing the remote/New installed empty sqlite because of pure V4 The road is never left.
        for (const summary of nextSummaries.values()) observeActionSummary(sessionTargetFrom(state.target, summary.sessionId), summary);
        state.summaries = nextSummaries;
        state.seeded = true;
        void seedMissingRowsFromInitialSnapshot(state, nextSummaries.values());
        const generation = state.indexSubscriptionGeneration;
        void repairSubagentTaskIndex({
          target: state.target,
          visibleSessionIds: new Set(nextSummaries.keys()),
          agentService,
          taskIndexRepo,
          isCurrent: () => isLiveState(state) && state.indexSubscriptionGeneration === generation,
          onRemoved: () =>
            emitWorkspaceTaskListChanged(state.target, undefined, "task_meta_changed"),
        }).catch((error) => {
          logger.warn(
            undefined,
            `Subagent History List Index Repair Failure workspace=${resolveWorkspaceKey(state.target)}`,
            error,
          );
        });
        completeIndexRecoveryFrame(state, deliveryKind);
        return;
      }
      // Decreased levels snapshot: The Basic Line diff After treatment, the price is equal to the loss deltas (conflated The word).
      for (const sessionId of state.summaries.keys()) {
        if (!nextSummaries.has(sessionId)) options.onActionTaskInvalidated?.(sessionTargetFrom(state.target, sessionId));
      }
      const previousSummaries = state.summaries;
      state.summaries = new Map();
      for (const summary of nextSummaries.values()) {
        processSummary(state, previousSummaries.get(summary.sessionId), summary, deliveryKind);
      }
      completeIndexRecoveryFrame(state, deliveryKind);
      return;
    }
    if (!state.indexHasAppliedBase) {
      // fresh task-index subscribe Never carrying base; initial Anything after the loss delta No can
      // established cold baseline. only owned snapshot Proof of complete condition.
      handleIndexGap(state, deliveryKind === "recovery" ? "recovery" : "online");
      return;
    }
    if (frame.toSeq <= state.indexSeq) {
      // A complete examination recovery If later authorized snapshot/online Coverage can be confirmed
      // delivery Success; common repeat is still silent abandoned.
      if (deliveryKind === "recovery" && state.indexHasAppliedBase) {
        completeIndexRecoveryFrame(state, deliveryKind);
      }
      return;
    }
    if (frame.fromSeq !== state.indexSeq) {
      handleIndexGap(state, deliveryKind);
      return;
    }
    for (const delta of frame.payload.deltas) {
      if (delta.op === "session.upserted") {
        const previous = state.summaries.get(delta.session.sessionId);
        if (deliveryKind === "online" && options.publishMcpMilestone && !isLocalRuntimeObserver(options.agentService, state.target)) {
          projectMcpMilestones(options.publishMcpMilestone, state.target, previous, delta.session);
        }
        processSummary(
          state,
          previous,
          delta.session,
          deliveryKind,
        );
        continue;
      }
      // session.removed: Meeting is deleted sqlite Getting to go task Remove the operation ( adapter deleteTask /
      // v4 deleteSession the order host Side end), here only the base line is retained.
      options.onActionTaskInvalidated?.(sessionTargetFrom(state.target, delta.sessionId));
      state.summaries.delete(delta.sessionId);
    }
    state.indexSeq = frame.toSeq;
    state.indexHasAppliedBase = true;
    completeIndexRecoveryFrame(state, deliveryKind);
  }

  function applyWorkspaceConfigFrame(
    state: WorkspaceIngestState,
    frame: WorkspaceConfigTopicFrame,
    deliveryKind: TopicDeliveryKind,
  ): void {
    if (disposed) return;
    if (deliveryKind === "online" && state.configRecovery && frame.payload.kind === "deltas") {
      if (state.configRecovery.frameApplied && frame.toSeq > state.configSeq) {
        state.configRecovery.postRecoveryGapPending = true;
      }
      return;
    }
    if (frame.payload.kind === "snapshot") {
      if (
        deliveryKind === "online" &&
        state.configHasAppliedBase &&
        frame.toSeq <= state.configSeq
      ) {
        return;
      }
      state.configLogEpoch = frame.payload.snapshot.logEpoch;
      state.configSeq = frame.toSeq;
      state.configHasAppliedBase = true;
    } else {
      if (!state.configHasAppliedBase) {
        handleConfigGap(state, deliveryKind === "recovery" ? "recovery" : "online");
        return;
      }
      if (frame.toSeq <= state.configSeq) {
        if (deliveryKind === "recovery" && state.configHasAppliedBase) {
          completeConfigRecoveryFrame(state, deliveryKind);
        }
        return;
      }
      if (frame.fromSeq !== state.configSeq) {
        handleConfigGap(state, deliveryKind);
        return;
      }
      state.configSeq = frame.toSeq;
      state.configHasAppliedBase = true;
    }
    const config =
      frame.payload.kind === "snapshot"
        ? frame.payload.snapshot.config
        : frame.payload.deltas.at(-1)?.config;
    if (!config || config.configOptions.length === 0) {
      // No list (no list) live session do not send the subscription seed): downstream useOrvletConfig received empty
      // configOptions It will delete the model directory of the chat toolbar.
      completeConfigRecoveryFrame(state, deliveryKind);
      return;
    }
    // v4 The load and OrvletConfigOption The structure ( shared Gold test backbone), zero direct radiation,
    // Down to Down workspace_config_options_update The Consumer ( useOrvletConfig and not changed.
    getWorkspaceEmitter({
      workspacePath: state.target.workspacePath,
      workspaceIdentity: state.target.workspaceIdentity,
    }).fire({
      type: "workspace_config_options_update",
      workspacePath: state.target.workspacePath,
      workspaceIdentity: state.target.workspaceIdentity,
      configOptions: config.configOptions,
    });
    completeConfigRecoveryFrame(state, deliveryKind);
  }

  function markAssemblyFault(
    state: WorkspaceIngestState,
    kind: "sessions-index" | "workspace-config",
    reasonCode: string,
    deliveryKind: TopicDeliveryKind | undefined,
  ): void {
    logger.warn(
      undefined,
      `task index ${kind} physical assembly failed reason=${reasonCode} workspace=${resolveWorkspaceKey(state.target)}`,
    );
    if (kind === "sessions-index") {
      if (deliveryKind === "online" && state.indexRecovery) {
        state.indexRecovery.postRecoveryGapPending ||= state.indexRecovery.frameApplied;
        return;
      }
      // malformed deliveryKind of owned fault cannot be dealt online The back is already there flight;
      // It is in the moment of recovery recovery fault Upgrade, otherwise start normal same-sub resync.
      handleIndexGap(state, deliveryKind ?? (state.indexRecovery ? "recovery" : "online"));
    } else {
      if (deliveryKind === "online" && state.configRecovery) {
        state.configRecovery.postRecoveryGapPending ||= state.configRecovery.frameApplied;
        return;
      }
      handleConfigGap(state, deliveryKind ?? (state.configRecovery ? "recovery" : "online"));
    }
  }

  function scheduleAssemblyExpiry(state: WorkspaceIngestState): void {
    if (state.assemblyTimer) clearTimeout(state.assemblyTimer);
    const expiries = [state.indexAssembler.nextExpiryAt, state.configAssembler.nextExpiryAt].filter(
      (value): value is number => value !== null,
    );
    if (expiries.length === 0) {
      state.assemblyTimer = null;
      return;
    }
    const nextExpiryAt = Math.min(...expiries);
    const timer = setTimeout(
      () => {
        state.assemblyTimer = null;
        const now = Date.now();
        for (const event of state.indexAssembler.expire(now)) {
          if (event.kind === "fault") {
            markAssemblyFault(
              state,
              "sessions-index",
              event.fault.reasonCode,
              faultDeliveryKindOf(event),
            );
          }
        }
        for (const event of state.configAssembler.expire(now)) {
          if (event.kind === "fault") {
            markAssemblyFault(
              state,
              "workspace-config",
              event.fault.reasonCode,
              faultDeliveryKindOf(event),
            );
          }
        }
        scheduleAssemblyExpiry(state);
      },
      Math.max(0, nextExpiryAt - Date.now()),
    );
    timer.unref?.();
    state.assemblyTimer = timer;
  }

  function handleSessionsIndexWire(
    state: WorkspaceIngestState,
    wire: SessionsIndexTopicWireCandidate,
  ): void {
    if (disposed || wire.topic !== indexTopicFor(state)) return;
    // ownership must be first assembly; foreign sub Not to occupy decoded staging.
    if (state.indexSubscriptionId === null) {
      if (state.indexPending) {
        stagePendingFrame(state, "sessions-index", state.indexPending, wire);
      }
      return;
    }
    if (wire.subscriptionId !== state.indexSubscriptionId) return;
    const events = state.indexAssembler.accept(wire);
    const fault = events.find((event) => event.kind === "fault");
    if (fault?.kind === "fault") {
      state.indexAssembler.abort(wire.topic, wire.subscriptionId);
      markAssemblyFault(
        state,
        "sessions-index",
        fault.fault.reasonCode,
        faultDeliveryKindOf(fault),
      );
    } else {
      for (const event of events) {
        if (event.kind === "complete") {
          applySessionsIndexFrame(state, event.frame, deliveryKindOf(event));
        }
      }
    }
    scheduleAssemblyExpiry(state);
  }

  function handleWorkspaceConfigWire(
    state: WorkspaceIngestState,
    wire: WorkspaceConfigTopicWireCandidate,
  ): void {
    if (disposed || wire.topic !== configTopicFor(state)) return;
    if (state.configSubscriptionId === null) {
      if (state.configPending) {
        stagePendingFrame(state, "workspace-config", state.configPending, wire);
      }
      return;
    }
    if (wire.subscriptionId !== state.configSubscriptionId) return;
    const events = state.configAssembler.accept(wire);
    const fault = events.find((event) => event.kind === "fault");
    if (fault?.kind === "fault") {
      state.configAssembler.abort(wire.topic, wire.subscriptionId);
      markAssemblyFault(
        state,
        "workspace-config",
        fault.fault.reasonCode,
        faultDeliveryKindOf(fault),
      );
    } else {
      for (const event of events) {
        if (event.kind === "complete") {
          applyWorkspaceConfigFrame(state, event.frame, deliveryKindOf(event));
        }
      }
    }
    scheduleAssemblyExpiry(state);
  }

  async function activateIndexSubscribe(
    state: WorkspaceIngestState,
    generation: number,
    pending: PendingTopicFrames<SessionsIndexTopicWireCandidate>,
    result: V4SessionsIndexSubscribeResult,
  ): Promise<void> {
    const stale =
      disposed ||
      generation !== state.indexSubscriptionGeneration ||
      pending.generation !== generation ||
      workspaceIngests.get(resolveWorkspaceKey(state.target)) !== state;
    if (stale) {
      discardPendingFrames(pending);
      // runtime Generation can be reused subscriptionId; Late to old ACK must not
      // The reverse withdrawal has been taken over by the new generation id route.
      if (!state.retiredAfterRuntimeUnavailable && state.indexSubscriptionId !== result.ack.subscriptionId) {
        await unsubscribeIndex(state, result.ack.subscriptionId);
      }
      return;
    }
    if (state.indexPending === pending) state.indexPending = null;
    if (pending.recoveryNeeded) {
      discardPendingFrames(pending);
      await unsubscribeIndex(state, result.ack.subscriptionId);
      if (generation === state.indexSubscriptionGeneration && isLiveState(state)) {
        void subscribeIndexTopic(state, "pre-ack-overflow", false);
      }
      return;
    }
    state.indexSubscriptionId = result.ack.subscriptionId;
    state.indexLogEpoch = result.ack.logEpoch;
    state.indexSeq = 0;
    // subscribe ACK of epoch/seq0 Only admission metadata; initial physical
    // frame It may not be completed or the test fails logical snapshot/delta The Atomic apply Only after there is base.
    state.indexHasAppliedBase = false;
    discardIndexRecovery(state);
    state.indexRetryAttempt = 0;
    state.indexLastWarnAt = null;
    const frames = pending.recoveryNeeded ? [] : [...pending.frames];
    discardPendingFrames(pending);
    for (const frame of frames) {
      if (frame.subscriptionId === result.ack.subscriptionId) {
        handleSessionsIndexWire(state, frame);
      }
    }
  }

  async function activateConfigSubscribe(
    state: WorkspaceIngestState,
    generation: number,
    pending: PendingTopicFrames<WorkspaceConfigTopicWireCandidate>,
    result: V4WorkspaceConfigSubscribeResult,
  ): Promise<void> {
    const stale =
      disposed ||
      generation !== state.configSubscriptionGeneration ||
      pending.generation !== generation ||
      workspaceIngests.get(resolveWorkspaceKey(state.target)) !== state;
    if (stale) {
      discardPendingFrames(pending);
      if (!state.retiredAfterRuntimeUnavailable && state.configSubscriptionId !== result.ack.subscriptionId) {
        await unsubscribeConfig(state, result.ack.subscriptionId);
      }
      return;
    }
    if (state.configPending === pending) state.configPending = null;
    if (pending.recoveryNeeded) {
      discardPendingFrames(pending);
      await unsubscribeConfig(state, result.ack.subscriptionId);
      if (generation === state.configSubscriptionGeneration && isLiveState(state)) {
        void subscribeConfigTopic(state, "pre-ack-overflow", false);
      }
      return;
    }
    state.configSubscriptionId = result.ack.subscriptionId;
    state.configLogEpoch = result.ack.logEpoch;
    state.configSeq = 0;
    state.configHasAppliedBase = false;
    discardConfigRecovery(state);
    state.configRetryAttempt = 0;
    state.configLastWarnAt = null;
    const frames = pending.recoveryNeeded ? [] : [...pending.frames];
    discardPendingFrames(pending);
    for (const frame of frames) {
      if (frame.subscriptionId === result.ack.subscriptionId) {
        handleWorkspaceConfigWire(state, frame);
      }
    }
  }

  function scheduleIndexRetry(state: WorkspaceIngestState, retryKind: TopicRetryKind): void {
    if (!isLiveState(state) || state.indexRetryTimer) return;
    const delay =
      retryKind === "provider-not-ready"
        ? PROVIDER_NOT_READY_RETRY_MS
        : Math.min(1_000, 25 * 2 ** Math.min(state.indexRetryAttempt, 5));
    state.indexRetryAttempt += 1;
    const timer = setTimeout(() => {
      state.indexRetryTimer = null;
      if (isLiveState(state)) {
        void subscribeIndexTopic(
          state,
          retryKind === "provider-not-ready" ? "provider-not-ready-wait" : "retry",
          false,
        );
      }
    }, delay);
    timer.unref?.();
    state.indexRetryTimer = timer;
  }

  function scheduleConfigRetry(state: WorkspaceIngestState, retryKind: TopicRetryKind): void {
    if (!isLiveState(state) || state.configRetryTimer) return;
    const delay =
      retryKind === "provider-not-ready"
        ? PROVIDER_NOT_READY_RETRY_MS
        : Math.min(1_000, 25 * 2 ** Math.min(state.configRetryAttempt, 5));
    state.configRetryAttempt += 1;
    const timer = setTimeout(() => {
      state.configRetryTimer = null;
      if (isLiveState(state)) {
        void subscribeConfigTopic(
          state,
          retryKind === "provider-not-ready" ? "provider-not-ready-wait" : "retry",
          false,
        );
      }
    }, delay);
    timer.unref?.();
    state.configRetryTimer = timer;
  }

  async function subscribeIndexTopic(
    state: WorkspaceIngestState,
    reason: TopicSubscribeReason,
    unsubscribeActive: boolean,
  ): Promise<void> {
    if (!isLiveState(state)) return;
    if (state.indexRetryTimer) clearTimeout(state.indexRetryTimer);
    state.indexRetryTimer = null;
    for (const sessionId of state.summaries.keys()) options.onActionTaskInvalidated?.(sessionTargetFrom(state.target, sessionId));
    const generation = ++state.indexSubscriptionGeneration;
    const previousSubscriptionId = state.indexSubscriptionId;
    state.indexSubscriptionId = null;
    discardIndexRecovery(state);
    clearIndexPendingState(state);
    if (unsubscribeActive && previousSubscriptionId) {
      await unsubscribeIndex(state, previousSubscriptionId);
      if (!isLiveState(state) || generation !== state.indexSubscriptionGeneration) return;
    }
    const indexPending = createPendingFrames<SessionsIndexTopicWireCandidate>(generation);
    state.indexPending = indexPending;
    try {
      const result = await agentService.subscribeSessionsIndexV4({
        ...state.target,
        visibility: "background",
        subscriberScope: TASK_INDEX_SUBSCRIBER_SCOPE,
        runtimePolicy: "existing-only",
      });
      await activateIndexSubscribe(state, generation, indexPending, result);
    } catch (error) {
      if (isLiveState(state) && state.indexSubscriptionGeneration === generation) {
        clearIndexPendingState(state);
        if (isRuntimeUnavailableError(error)) {
          state.runtimeGeneration = null;
          return;
        }
        const retryKind = isProviderNotReadyError(error) ? "provider-not-ready" : "transient";
        logTopicSubscribeFailure(state, "sessions-index", reason, error, retryKind);
        scheduleIndexRetry(state, retryKind);
      }
    }
  }

  async function subscribeConfigTopic(
    state: WorkspaceIngestState,
    reason: TopicSubscribeReason,
    unsubscribeActive: boolean,
  ): Promise<void> {
    if (!isLiveState(state)) return;
    if (state.configRetryTimer) clearTimeout(state.configRetryTimer);
    state.configRetryTimer = null;
    const generation = ++state.configSubscriptionGeneration;
    const previousSubscriptionId = state.configSubscriptionId;
    state.configSubscriptionId = null;
    discardConfigRecovery(state);
    clearConfigPendingState(state);
    if (unsubscribeActive && previousSubscriptionId) {
      await unsubscribeConfig(state, previousSubscriptionId);
      if (!isLiveState(state) || generation !== state.configSubscriptionGeneration) return;
    }
    const configPending = createPendingFrames<WorkspaceConfigTopicWireCandidate>(generation);
    state.configPending = configPending;
    try {
      const result = await agentService.subscribeWorkspaceConfigV4({
        ...state.target,
        visibility: "background",
        subscriberScope: TASK_INDEX_SUBSCRIBER_SCOPE,
        runtimePolicy: "existing-only",
      });
      await activateConfigSubscribe(state, generation, configPending, result);
    } catch (error) {
      if (isLiveState(state) && state.configSubscriptionGeneration === generation) {
        clearConfigPendingState(state);
        if (isRuntimeUnavailableError(error)) {
          state.runtimeGeneration = null;
          return;
        }
        const retryKind = isProviderNotReadyError(error) ? "provider-not-ready" : "transient";
        logTopicSubscribeFailure(state, "workspace-config", reason, error, retryKind);
        scheduleConfigRetry(state, retryKind);
      }
    }
  }

  function ensureWorkspaceFrameListeners(state: WorkspaceIngestState): void {
    if (!isLiveState(state) || state.frameListenersInstalled) return;
    const workspace = state.target;
    // dormant state jumping for the first time establish, runtime available And then go straight
    // resubscribe; default listener If it exists, the same read Innerly follow response of initial
    // frame No one consumes. listener must be one subscribe Pre-sync installed and crossed runtime Replacement of use.
    state.disposables.push(
      agentService.onDynamicSessionsIndexFrame(workspace)((frame) =>
        handleSessionsIndexWire(state, frame),
      ),
      agentService.onDynamicWorkspaceConfigFrame(workspace)((frame) =>
        handleWorkspaceConfigWire(state, frame),
      ),
    );
    state.frameListenersInstalled = true;
  }

  async function establishWorkspaceSubscriptions(state: WorkspaceIngestState): Promise<void> {
    // First listen and then start the subscription: stdio the same read will first resolve response promise, Sync fire
    // initial notification, while await continuation It has not yet been operated; therefore handler must staging,
    // Ensure subscriptionId is registered in JavaScript before processing responses.
    ensureWorkspaceFrameListeners(state);
    await Promise.all([
      subscribeIndexTopic(state, "initial", false),
      subscribeConfigTopic(state, "initial", false),
    ]);
  }

  /**
   * Resubscribes to workspace streams after agent runtime process restart.
   * Restores listeners on the new process instance and updates subscription IDs.
   */
  function resubscribeWorkspaceAfterRuntimeRestart(workspaceKey: string): void {
    if (disposed) return;
    const state = workspaceIngests.get(workspaceKey);
    if (!state) return;
    // Legacy restart has no generation/lease evidence for rearming a remote owner.
    if (!hasRuntimeLifecycle && leasedRemote(state.target.workspaceIdentity)) return;
    ensureWorkspaceFrameListeners(state);
    // The previous two topic shared Promise.all On the one side, a temporary failure
    // Cancel the other side of successful new subscriptions. now each fresh subscribe + Avoid re-examination.
    void subscribeIndexTopic(state, "runtime-restart", false);
    void subscribeConfigTopic(state, "runtime-restart", false);
  }

  const availableRuntimeGenerationByWorkspaceKey = new Map<string, number>();
  const hasRuntimeLifecycle = Boolean(agentService.onAgentRuntimeLifecycle);

  function suspendWorkspaceAfterRuntimeUnavailable(workspaceKey: string, generation: number, authoritativeCurrent: boolean): void {
    const state = workspaceIngests.get(workspaceKey);
    if (!state || state.runtimeGeneration !== generation) return;
    const remote = leasedRemote(state.target.workspaceIdentity);
    if (remote && !authoritativeCurrent) return;
    state.runtimeGeneration = null;
    state.indexSubscriptionGeneration += 1;
    state.configSubscriptionGeneration += 1;
    state.indexRecoveryGeneration += 1;
    state.configRecoveryGeneration += 1;
    if (state.indexRetryTimer) clearTimeout(state.indexRetryTimer);
    if (state.configRetryTimer) clearTimeout(state.configRetryTimer);
    state.indexRetryTimer = null;
    state.configRetryTimer = null;
    discardIndexRecovery(state);
    discardConfigRecovery(state);
    clearPendingState(state);
    // runtime Called after withdrawal unsubscribe/retry will reintroduce getClient.
    // unavailable Only local ownership; CLI The internal subscription has been destroyed with the process, no longer sent cleaning RPC.
    for (const sessionId of state.summaries.keys()) options.onActionTaskInvalidated?.(sessionTargetFrom(state.target, sessionId));
    state.indexSubscriptionId = null;
    state.configSubscriptionId = null;
    if (remote) {
      state.retiredAfterRuntimeUnavailable = true;
      workspaceIngests.delete(workspaceKey);
      state.summaries.clear();
      for (const subscription of state.disposables.splice(0)) {
        try { subscription.dispose(); } catch { /* Release the remaining owned listeners too. */ }
      }
      state.frameListenersInstalled = false;
    }
  }

  const runtimeLifecycleDisposable = agentService.onAgentRuntimeLifecycle?.((event) => {
    if (disposed) return;
    if (event.state === "unavailable") {
      const authoritativeCurrent = availableRuntimeGenerationByWorkspaceKey.get(event.workspaceKey) === event.runtimeIdentity.generation;
      if (authoritativeCurrent) {
        availableRuntimeGenerationByWorkspaceKey.delete(event.workspaceKey);
      }
      suspendWorkspaceAfterRuntimeUnavailable(event.workspaceKey, event.runtimeIdentity.generation, authoritativeCurrent);
      return;
    }

    availableRuntimeGenerationByWorkspaceKey.set(
      event.workspaceKey,
      event.runtimeIdentity.generation,
    );
    const existing = workspaceIngests.get(event.workspaceKey);
    if (!existing) {
      // Lifecycle carries no remote lease; wait for an explicit owner route.
      if (leasedRemote(event.workspaceIdentity)) return;
      ensureWorkspaceSubscription({
        workspacePath: event.workspacePath,
        workspaceIdentity: event.workspaceIdentity,
      });
      return;
    }
    if (existing.runtimeGeneration === event.runtimeIdentity.generation) return;
    // A live remote lease cannot be reassigned from a lease-less availability event.
    if (leasedRemote(existing.target.workspaceIdentity) && existing.runtimeGeneration !== null) return;
    existing.runtimeGeneration = event.runtimeIdentity.generation;
    resubscribeWorkspaceAfterRuntimeRestart(event.workspaceKey);
  });

  // Old Testing Equipment/host no lifecycle Time to retain restart Compatibility; Production is only going available/unavailable.
  const runtimeRestartedDisposable = hasRuntimeLifecycle
    ? undefined
    : agentService.onAgentRuntimeRestarted?.((event) =>
        resubscribeWorkspaceAfterRuntimeRestart(event.workspaceKey),
      );

  function ensureWorkspaceSubscription(target: OrvletAgentWorkspaceTarget): void {
    if (disposed) {
      return;
    }
    if (!target.workspacePath) {
      return;
    }
    const key = resolveWorkspaceKey(target);
    const remote = leasedRemote(target.workspaceIdentity);
    if (remote && !target.remoteSessionId?.trim()) return;
    const existing = workspaceIngests.get(key);
    if (existing) {
      if (remote && existing.target.remoteSessionId !== target.remoteSessionId) {
        throw Object.assign(new Error("The remote workspace ingest belongs to a different live connection. Release its current owner before subscribing."), { code: "ORVLET_REMOTE_INGEST_LEASE_CONFLICT" });
      }
      return;
    }
    const state: WorkspaceIngestState = {
      target: {
        workspacePath: target.workspacePath,
        workspaceIdentity: target.workspaceIdentity,
        remoteSessionId: target.remoteSessionId,
      },
      runtimeGeneration: availableRuntimeGenerationByWorkspaceKey.get(key) ?? null,
      indexSubscriptionId: null,
      configSubscriptionId: null,
      indexSubscriptionGeneration: 0,
      configSubscriptionGeneration: 0,
      indexPending: null,
      configPending: null,
      indexLogEpoch: null,
      indexSeq: 0,
      configLogEpoch: null,
      configSeq: 0,
      indexHasAppliedBase: false,
      configHasAppliedBase: false,
      indexRecovery: null,
      configRecovery: null,
      indexRecoveryGeneration: 0,
      configRecoveryGeneration: 0,
      indexRetryTimer: null,
      configRetryTimer: null,
      indexRetryAttempt: 0,
      configRetryAttempt: 0,
      indexLastWarnAt: null,
      configLastWarnAt: null,
      summaries: new Map(),
      seeded: false,
      frameListenersInstalled: false,
      disposables: [],
      indexAssembler: new TopicWireFrameAssembler(sessionsIndexTopicFrameSchema),
      configAssembler: new TopicWireFrameAssembler(workspaceConfigTopicFrameSchema),
      assemblyTimer: null,
    };
    // First to write Map, Avoid repeated subscribers during the period of subscription creation.
    workspaceIngests.set(key, state);
    // lifecycle when available, lack of runtime of workspace Only retain dormant Position; Passive observer
    // Not to start CLI. previous host no lifecycle Time to use clearly ensure Compatibility of behavior.
    if (!hasRuntimeLifecycle || state.runtimeGeneration !== null) {
      void establishWorkspaceSubscriptions(state);
    }
  }

  async function syncSnapshotAndBroadcast(
    snapshot: OrvletSessionStateSnapshot,
    options: {
      modelOverride?: string;
      thoughtLevelOverride?: string;
      moveGroupedTaskToTop?: boolean;
      unreadSignal?: OrvletWorkspaceTaskListChanged["unreadSignal"];
      broadcastReason: OrvletWorkspaceTaskListChanged["reason"];
    },
  ): Promise<OrvletTaskMeta> {
    const meta = buildMetaFromSnapshot(snapshot, options);
    // previous child Objective of the label page resume Still synchronized snapshots;read-only details cannot be rewritten as main task.
    if (snapshot.session.sessionKind === "subagent_child") return meta;
    // The branch the task is working on, so task search can find it by branch name (specs/session-search.md).
    // A remote workspace this Host does not own is never read from a local path.
    const gitBranch = leasedRemote(meta.workspaceIdentity)
      ? undefined
      : await readWorkspaceGitBranchCached(meta.workspacePath).catch(() => undefined);
    if (gitBranch) meta.gitBranch = gitBranch;
    // The pull requests this task created, so task search finds it by address or number (specs/session-pull-request-links.md).
    const pullRequests = collectCreatedPullRequests(snapshot.messages);
    if (pullRequests.length > 0) {
      meta.pullRequests = pullRequests;
    }
    // At the same time take snapshot.messages And I see the word of the word,
    // let TaskSearchDialog The search can be done; old sqlite The next time you arrive here, it will be naturally filled.
    const searchableText = buildSearchableTextFromSnapshot(snapshot);
    // desktop-continuous First to submit task row, Added again grouped sort_order,
    // sessions-index There will be a disorder between two times task exposed to Renderer, It produces first down and then back to the top.
    const { meta: persisted, initializedGroupedOrder } = options?.moveGroupedTaskToTop
      ? await taskIndexRepo.syncTaskMetaAtGroupedTop({ meta, searchableText })
      : {
          meta: await taskIndexRepo.syncTaskMeta({ meta, searchableText }),
          initializedGroupedOrder: false,
        };
    // A task becoming visible is new to this window even when another window's syncer, sharing the on-disk
    // index, wrote its row and grouped order first (specs/desktop-windows.md, "The same local project in two windows").
    const announceCreated = initializedGroupedOrder || options.moveGroupedTaskToTop === true;
    const pullRequestsChanged = pullRequests.length > 0 && notifyPullRequestsLinked(persisted, pullRequests);
    if (taskOutputStore) {
      // The task's outputs are a projection of the same snapshot; a failure never blocks the index.
      void taskOutputStore
        .syncFromTranscript({
          workspaceKey: persisted.workspaceIdentity?.trim() || persisted.workspacePath,
          workspacePath: persisted.workspacePath,
          taskId: persisted.taskId,
          title: persisted.title,
          messages: snapshot.messages,
        })
        .catch((error: unknown) => {
          logger.warn(undefined, `Task outputs sync failed taskId=${persisted.taskId}`, error);
        });
    }
    // createSession When I just came back snapshot no longer title and not user message,
    // default title will fall "New session" This is the position"No user content yet"The photo should not be broadcast UI,
    // Otherwise, the side bar will shine first "New session", Wait sendPrompt After it is completed, it is changed to real prompt The text.
    // sqlite The line remains to be written, let the subsequent title update applyAgentPatch It is possible to find the match; that time
    // The title triggered broadcast is the moment when the user first sees this session in the list, the title directly is the prompt The text will not flash.
    if (!hasUserVisibleContent(snapshot)) {
      if (announceCreated) {
        // Preheating session from draft When the upgrading, grouped The order will be set before the first title.
        // Even if it is not broadcast for a while task meta, must also be notified renderer to regain structure;
        // otherwise sessions-index has shown task, structure It remains unregulated, and the current process will complete it to the end.
        emitWorkspaceTaskListChanged(
          {
            workspacePath: persisted.workspacePath,
            workspaceIdentity: persisted.workspaceIdentity,
            taskId: persisted.taskId,
          },
          undefined,
          "task_created",
        );
      }
      return persisted;
    }
    emitWorkspaceTaskListChanged(
      {
        workspacePath: persisted.workspacePath,
        workspaceIdentity: persisted.workspaceIdentity,
        taskId: persisted.taskId,
      },
      persisted,
      // sessions-index You may see it earlier than the first time grouped sort_order The Lack.
      // First initiation must be used task_created Notification in operation grouped structure cache lapses;
      // duplicate snapshot No new order, still retain the original call status/title the word.
      // A sync that first records pull request links is a meta change: sessions-index does not carry
      // pullRequests, and the sidebar refetches index metadata only for task_meta_changed (row 3196).
      announceCreated ? "task_created" : pullRequestsChanged ? "task_meta_changed" : options.broadcastReason,
      options.unreadSignal ? { unreadSignal: options.unreadSignal } : undefined,
    );
    return persisted;
  }

  async function syncTaskModel(
    target: OrvletAgentSessionTarget,
    model: string,
  ): Promise<OrvletTaskMeta | null> {
    const normalizedModel = model.trim();
    if (!normalizedModel) {
      return null;
    }
    try {
      return await taskIndexRepo.updateTaskState({
        workspacePath: target.workspacePath,
        workspaceIdentity: target.workspaceIdentity,
        taskId: target.sessionId,
        patch: { model: normalizedModel },
      });
    } catch (error) {
      logger.warn(undefined, `synchronous task The model to task index failed taskId=${target.sessionId}`, error);
      return null;
    }
  }

  return {
    ensureWorkspaceSubscription,

    ensureSessionSubscription(
      target: OrvletAgentSessionTarget,
      _options?: {
        includeSnapshot?: boolean;
      },
    ): void {
      if (!target.sessionId || !target.workspacePath) {
        return;
      }
      ensureWorkspaceSubscription({
        workspacePath: target.workspacePath,
        workspaceIdentity: target.workspaceIdentity,
        remoteSessionId: target.remoteSessionId,
      });
    },

    syncSnapshotAndBroadcast,

    syncTaskModel,

    emitWorkspaceTaskListChanged,

    getWorkspaceEmitter,

    onDynamicWorkspaceEvent(workspace: WorkspaceEventInput) {
      // mounting the task list will, for every restored workspace Call this entrance. monitoring incident does not represent
      // Users use this workspace, It is prohibited to activate sessions-index or start Agent.
      return getWorkspaceEmitter(workspace).event;
    },

    onSessionTerminalEvent: terminalEventEmitter.event,

    onSessionTurnStarted: turnStartedEmitter.event,

    onSessionReadyEvent: readyEventEmitter.event,

    disposeAll(): void {
      disposed = true;
      for (const state of workspaceIngests.values()) {
        state.indexSubscriptionGeneration += 1;
        state.configSubscriptionGeneration += 1;
        state.indexRecoveryGeneration += 1;
        state.configRecoveryGeneration += 1;
        if (state.indexRetryTimer) clearTimeout(state.indexRetryTimer);
        if (state.configRetryTimer) clearTimeout(state.configRetryTimer);
        state.indexRetryTimer = null;
        state.configRetryTimer = null;
        discardIndexRecovery(state);
        discardConfigRecovery(state);
        clearPendingState(state);
        clearActiveSubscriptions(state);
        for (const disposable of state.disposables) {
          try {
            disposable.dispose();
          } catch {
            // ignore dispose Unusual, make sure all subscriptions are trying to release
          }
        }
      }
      workspaceIngests.clear();
      membership?.dispose();
      for (const emitter of workspaceEmitters.values()) {
        emitter.dispose();
      }
      workspaceEmitters.clear();
      terminalEventEmitter.dispose();
      turnStartedEmitter.dispose();
      readyEventEmitter.dispose();
      runtimeLifecycleDisposable?.dispose();
      runtimeRestartedDisposable?.dispose();
      availableRuntimeGenerationByWorkspaceKey.clear();
    },
  };
}

function buildMetaFromSnapshot(
  snapshot: OrvletSessionStateSnapshot,
  options?: {
    modelOverride?: string;
    thoughtLevelOverride?: string;
  },
): OrvletTaskMeta {
  const modelOverride = options?.modelOverride?.trim();
  const thoughtLevelOverride = options?.thoughtLevelOverride?.trim();
  const meta: OrvletTaskMeta = {
    taskId: snapshot.session.sessionId,
    traceId: snapshot.session.traceId ?? generateTraceId(snapshot.session.sessionId),
    title: deriveTitleFromSnapshot(snapshot),
    workspacePath: snapshot.session.workspace.workspacePath,
    workspaceIdentity: snapshot.session.workspace.workspaceIdentity,
    createdAt: snapshot.session.createdAt,
    updatedAt: snapshot.session.updatedAt,
    mode: fromOrvletMode(snapshot.session.mode),
    // When the user’s displayed cut model or history model is not available, session Operations have brought a new available model.
    // This scene should be synchronized sqlite of task model, Otherwise, the next recovery will continue to jump from the historical model that has been deleted;
    // The ordinary history of the fast picture still goes the latest news model priority, avoiding being misinfected settings.current The reverse pollution index.
    model: modelOverride || formatTaskMetaModelSelectionFromSnapshot(snapshot),
    // History task when recovery snapshot.settings.thoughtLevel may still be with workspace The latest value of the draft.
    // When the recovery entrance has been brought up task-local thoughtLevel The time, sqlite It must be written in the input value to avoid the next opening to continue being polluted.
    thoughtLevel: thoughtLevelOverride || snapshot.settings.thoughtLevel.current,
    provider: ORVLET_AGENT_PROVIDER,
    ...(snapshot.session.origin ? { origin: snapshot.session.origin } : {}),
    status: deriveOrvletTaskStatusFromSessionSnapshot(snapshot),
    lastError: snapshot.projection.lastError
      ? {
          code: snapshot.projection.lastError.code ?? snapshot.projection.lastError.type,
          ...(snapshot.projection.lastError.detail
            ? { detail: snapshot.projection.lastError.detail }
            : {}),
          // sessions-index terminal resync and task service snapshot You must share the same part
          // lastError The reason, otherwise, the mistake of the cold heat of the two reading routes will be flushed.
          ...(snapshot.projection.lastError.attribution
            ? { attribution: snapshot.projection.lastError.attribution }
            : {}),
          message: snapshot.projection.lastError.message,
        }
      : undefined,
  };
  if (Object.prototype.hasOwnProperty.call(snapshot.projection, "target")) {
    // target Field default means this snapshot Not provided goal information, which cannot cover the old index;
    // null It is said DB clearly no goal, Need to be clean task-index The goal.
    meta.target = snapshot.projection.target
      ? fromOrvletGoal(snapshot.projection.target)
      : snapshot.projection.target;
  }
  const extraSnapshot = snapshot as unknown as {
    providerBrand?: string;
    startupPhase?: string;
    parkedOnSubagents?: boolean;
    activeSubagentCount?: number;
  };
  if (extraSnapshot.providerBrand) meta.providerBrand = extraSnapshot.providerBrand;
  if (extraSnapshot.startupPhase) meta.startupPhase = extraSnapshot.startupPhase;
  if (extraSnapshot.parkedOnSubagents !== undefined) meta.parkedOnSubagents = extraSnapshot.parkedOnSubagents;
  if (extraSnapshot.activeSubagentCount !== undefined) meta.activeSubagentCount = extraSnapshot.activeSubagentCount;
  return meta;
}

function deriveTitleFromSnapshot(snapshot: OrvletSessionStateSnapshot): string {
  return resolveOrvletVisibleSessionTitle({
    title: snapshot.session.title,
    messages: snapshot.messages,
    target: snapshot.projection.target,
  });
}

// createSession When I just returned snapshot No real title and not user message,
// Take this"Empty Session"The radio out will make the side bar first flash "New session" occupation of place.
// Judgment here"Are there users that can see content?", Not just writing sqlite Not broadcasting, but true title Again to broadcast.
function hasUserVisibleContent(snapshot: OrvletSessionStateSnapshot): boolean {
  const title = snapshot.session.title?.trim() ?? "";
  if (title && !isOrvletGoalContinuationReminderText(title)) {
    return true;
  }
  if (snapshot.projection.target?.objective.trim()) {
    return true;
  }
  return snapshot.messages.some((message) => {
    if (message.info.role !== "user") return false;
    if (isOrvletModelOnlySyntheticUserMessage(message)) return false;
    return message.parts.some((part) => part.type === "text" && part.text.trim().length > 0);
  });
}

function fromOrvletMode(mode: OrvletSessionMode): OrvletTaskMode {
  return mode === "build" ? "build" : mode;
}

function fromOrvletGoal(
  goal: NonNullable<OrvletSessionStateSnapshot["projection"]["target"]>,
): OrvletTaskGoal {
  return {
    sessionID: goal.sessionId,
    targetID: goal.targetId,
    objective: goal.objective,
    summaryTitle: goal.summaryTitle,
    status: goal.status,
    tokenBudget: goal.tokenBudget,
    tokensUsed: goal.tokensUsed,
    timeUsedSeconds: goal.timeUsedSeconds,
    time: {
      created: goal.createdAt,
      updated: goal.updatedAt,
    },
  };
}
