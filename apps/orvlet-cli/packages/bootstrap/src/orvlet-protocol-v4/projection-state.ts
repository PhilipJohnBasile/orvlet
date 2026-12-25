// ProductProjection state factory and origin rules.
// This file contains only pure functions: initial snapshot, availability/inputRouting from origin, revision submitted for judgment.
import type {
  ActionAvailability,
  ConversationDelta,
  ConversationSnapshot,
  GoalState,
  InputRouting,
  SessionActionAvailability,
  SessionControl,
  StatePatch,
} from "@orvlet/shared/orvlet-protocol-v4";

/**
 * traceId guard for cold recovery of synthetic events.
 * Synthesized events are "view rebuilding" rather than authorized user actions: synthetic events of config type such as ModelSelected
 * update projections config, but do not claim seed authority
 * (configModelTouchedByEvent) —
 * Otherwise, the last round of history would overwrite the runtime real value written back on resume (including the design format).
 */
export const HYDRATION_TRACE_ID = "hydrate-trace";

export function createInitialConversationSnapshot(
  sessionId: string,
  logEpoch: string,
): ConversationSnapshot {
  return {
    protocolVersion: 1,
    sessionId,
    logEpoch,
    seq: 0,
    revision: 0,
    control: {
      // draft decision: the session entity already exists but has not yet been entered.
      phase: "draft",
      sessionEnded: false,
      canStop: false,
      stopState: "idle",
      stopTargetKind: "unknown",
      activeWorks: [],
      lastError: null,
      apiRetry: null,
    },
    availability: computeAvailability({
      phase: "draft",
      goalStatus: null,
      compacting: false,
      goalVerifying: false,
      queueLength: 0,
      autoDrain: true,
    }),
    inputRouting: computeInputRouting(
      {
        phase: "draft",
        goalStatus: null,
        compacting: false,
        goalVerifying: false,
        queueLength: 0,
        autoDrain: true,
      },
      "queue",
    ),
    meta: { title: "", titleSource: "default" },
    // mode initial value = core's standard collaboration model (session-mode-port getMode falls back to "build").
    // SessionCreated: even in incident mode, draft Requirements are invisible deltas (no revision bump);
    // Persistence preference is built the first time SessionModeChanged occurs (TODO: draft the term revision, seed channel).
    config: {
      provider: "",
      model: "",
      thought: "",
      thoughtLevels: [],
      followupMode: "queue",
      mode: "build",
    },
    modelTransition: null,
    usage: {
      contextWindow: null,
      cumulative: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    },
    queue: { items: [], autoDrain: true },
    pendingInteractions: [],
    pendingCommands: [],
    backgroundWorks: [],
    subagents: { revision: 0, childSessionIds: [], running: [], endedTotal: 0 },
    goal: null,
    plan: null,
    // Opening: not reviewed first; activate() after the report is written by the project.
    workspaceHookAdmission: null,
    interruption: null,
    transcriptSave: null,
    rows: { window: [], totalCount: 0, firstRowId: null },
  };
}

const ALLOWED: ActionAvailability = { allowed: true };

function denied(reasonCode: string): ActionAvailability {
  return { allowed: false, reasonCode };
}

// guard: the source input page (with the projection source). compacting/goalVerifying are not independent phases.
// (phase Closed; from activeWorks / goal.status entry after birth.)
// queueLength/autoDrain used to hold the origin.
interface AvailabilityContext {
  phase: SessionControl["phase"];
  goalStatus: GoalState["status"] | null;
  compacting: boolean;
  goalVerifying: boolean;
  queueLength: number;
  autoDrain: boolean;
}

// The judgment and evaluate in packages/formal-proof/src/model.ts are compatible with each other.
// (The Gold Test formal-proof-consistency is the backstop; reasonCode = product-protocol guard id.)
export function computeAvailability(context: AvailabilityContext): SessionActionAvailability {
  const { phase, goalStatus, compacting } = context;
  const running = phase === "running" || phase === "prewarming";
  const compact = compacting
    ? // formal-proof: duplicateCompactRejected — the running/queued compact
    // operation lock is heavy.
      denied("compactOperationLock")
    : phase === "draft"
      ? // formal-proof: idleCannotCompact — no compression for the subtitle.
        denied("idleCannotCompact")
      : // running/goal verifier Time to enter typed FIFO, completed Immediately implemented or entered held queue.
        ALLOWED;
  return {
    fork: compacting
      ? denied("compactOperationLock")
      : phase === "draft"
        ? denied("forkTargetNotStable")
        : ALLOWED,
    compact,
    switchModelConfig: ALLOWED,
    setFollowupMode: ALLOWED,
    queueEdit: ALLOWED,
    sendQueuedNow: compacting
      ? denied("compactOperationLock")
      : running
        ? ALLOWED
        : denied("sendQueuedNowRequiresRunning"),
    // Independence pauseGoal Changed target the product; verifier/notSatisfied The underlying period target Still is active,
    // Therefore, it is also permitted to suspend, not to require that the present must exist provider abort controller.
    pauseGoal:
      goalStatus === "active" || goalStatus === "verifying" || goalStatus === "notSatisfied"
        ? ALLOWED
        : denied(goalStatus === null ? "noGoalToPause" : "goalNotActive"),
    // resumeGoal = stopPausesActiveGoalTarget The reverse operation: only paused can be recovered.
    resumeGoal:
      goalStatus === "paused"
        ? ALLOWED
        : denied(goalStatus === null ? "noGoalToResume" : "goalNotPaused"),
  };
}

export function computeInputRouting(
  context: AvailabilityContext,
  followupMode: "queue" | "guide",
): InputRouting {
  // formal-proof: compactingAcceptsFutureInput
  // — compact it is a maintenance step, input is a future intention → join
  // the team, not interrupt compact.
  if (context.compacting) {
    return { mode: "enqueue", reasonCode: "compactingAcceptsFutureInput" };
  }
  // goal verifier is completion-blocking active work, But not normal
  // assistant active turn; Just see phase=running will be guide Try under the model steer,
  // core Not at this time steerable activeTurn, The user does not enter queue Not in history.
  if (context.goalVerifying) {
    return { mode: "enqueue", reasonCode: "goalVerifierAcceptsFutureInput" };
  }
  if (context.phase === "running" || context.phase === "prewarming") {
    return { mode: followupMode === "guide" ? "guide" : "enqueue" };
  }
  // completed + queue>0 + autoDrain=false when the entrance is silent;
  // The client is presented clear/keep The choice, disposition by command to the up.
  const completed =
    context.phase === "completedSuccess" || context.phase === "completedInterrupted" || context.phase === "error";
  if (completed && context.queueLength > 0 && !context.autoDrain) {
    return { mode: "choice", reasonCode: "heldQueueInputRequiresChoice" };
  }
  return { mode: "startNow" };
}

// revision Transmission Rules (Closed Definition): Changes in line structure + A The area ( usage/pendingCommands Except for changes +1.
// `workflowRuns` **It’s not on the list**, to enter usage/pendingCommands The exemption category: It is high frequency derived data
// (each point of agreement 5 Subsequent migration, with a single revision Fields, and nothing command of
// baseRevision CAS read it — included will give run each nod migration
// during the flight is trembling conversation revision,
// increased CAS false failure is.
const REVISION_BEARING_PATCH_KEYS: ReadonlyArray<keyof StatePatch> = [
  "control",
  "availability",
  "inputRouting",
  "meta",
  "config",
  "queue",
  "pendingInteractions",
  "backgroundWorks",
  "subagents",
  "goal",
  "plan",
];

export function deltaBumpsRevision(delta: ConversationDelta): boolean {
  switch (delta.op) {
    case "row.appended":
    case "row.upserted":
    case "row.removed":
      return true;
    case "row.delta":
      return false;
    case "state.updated":
      return REVISION_BEARING_PATCH_KEYS.some((key) => delta.patch[key] !== undefined);
  }
}
