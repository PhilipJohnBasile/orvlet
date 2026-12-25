// sessions-index topic on the CLI side of the protocol: one sessions set per workspace
// ConversationSnapshot is derived from SessionSummary, and maintains a conflated latest + generated upsert/remove delta.
// Purely by convention, no IO; the publisher (sessions-index-publisher) is responsible for seq accounting and construction,
// Events are subscribed and flushed by the reversal gateway (v4-gateway).
import { isDelegatedBackgroundWork } from "@orvlet/shared/background-work-classification";
import {
  deriveSessionActivitySummary,
  deriveSessionWorkflowActivity,
  sessionActivitySummariesEqual,
  type ConversationSnapshot,
  type SessionSummary,
  type SessionsIndexDelta,
  type SessionsIndexSnapshot,
} from "@orvlet/shared/orvlet-protocol-v4";

/** Provides the session-level information required by a summary (from the snapshot session-store record / event time). */
export interface SessionSummaryDeriveExtra {
  workspaceId: string;
  createdAt: number;
  lastActivityAt: number;
  parentSessionId?: string;
  /** specs/composer-resume-session.md; omitted by a live projection whose record has no origin yet. */
  origin?: "app" | "cli";
}

const MAX_PREVIEW_CHARS = 120;

/** Derives SessionSummary from ConversationSnapshot + session metadata (pure function, can be golden-tested). */
function deriveSessionSummary(
  snapshot: ConversationSnapshot,
  extra: SessionSummaryDeriveExtra,
): SessionSummary {
  // The last assistantText row uses its text as the preview (≤120 characters).
  let lastAssistantPreview: string | undefined;
  const rows = snapshot.rows.window;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    if (
      !lastAssistantPreview &&
      row &&
      row.kind === "assistantText" &&
      row.text.trim().length > 0
    ) {
      lastAssistantPreview = row.text.slice(0, MAX_PREVIEW_CHARS);
    }
    if (lastAssistantPreview) break;
  }
  // Rows 3143 and 3208: a dev server left running is not work the agent is waiting on.
  const hasBackgroundWork = snapshot.backgroundWorks.some((work) => isDelegatedBackgroundWork(work));
  // Sidebar workflow run data:
  // The sidebar uses the same snapshot of workflowRuns + backgroundWorks and does not need to subscribe to run progress.
  const workflowActivity = deriveSessionWorkflowActivity({
    workflowRuns: snapshot.workflowRuns,
    backgroundWorks: snapshot.backgroundWorks,
  });
  // workspaceHookReview is shown by Hooks Settings and does not downgrade the permission/userInput sidebar indicators.
  const pending = snapshot.pendingInteractions.find(
    (interaction) => interaction.kind === "permission" || interaction.kind === "userInput",
  );
  const permissionCount = snapshot.pendingInteractions.filter(
    (interaction) => interaction.kind === "permission",
  ).length;
  const userInputCount = snapshot.pendingInteractions.filter(
    (interaction) => interaction.kind === "userInput",
  ).length;
  // Fast trimming for compatibility with reset migrations or sticky test structures: not due to the new lightweight toolName project,
  // In old pending interactions, a missing payload blocks the entire task list at that time.
  const pendingPayload = pending?.payload;
  const pendingToolName =
    pendingPayload && "toolName" in pendingPayload ? pendingPayload.toolName : undefined;
  const pendingInteraction =
    pending &&
    pendingPayload &&
    (pendingPayload.kind === "permission" || pendingPayload.kind === "userInput")
      ? {
          interactionId: pending.interactionId,
          kind: pendingPayload.kind,
          ...(pendingToolName ? { toolName: pendingToolName } : {}),
          ...(pending.autoResolution ? { autoResolution: pending.autoResolution } : {}),
        }
      : undefined;
  // Row 3305: the parent turn is parked on subagents only when the runtime itself reports foreground subagent work while the
  // thread is running; a background child running beside the parent is not a parent wait.
  const foregroundSubagentCount = snapshot.control.phase === "running"
    ? snapshot.control.activeWorks.filter((work) => work.kind === "foregroundSubagent").length
    : 0;
  const actionTurn = snapshot.rows.window.findLast((row) => row.kind === "turnHeader");
  const hasActionTurn = actionTurn?.turnId && Number.isSafeInteger(actionTurn.createdAtSeq) && actionTurn.createdAtSeq >= 0;
  return {
    sessionId: snapshot.sessionId,
    workspaceId: extra.workspaceId,
    ...(extra.parentSessionId ? { parentSessionId: extra.parentSessionId } : {}),
    title: snapshot.meta.title,
    titleSource: snapshot.meta.titleSource,
    ...(extra.origin ? { origin: extra.origin } : {}),
    ...(snapshot.config.agentProfile
      ? { agentProfile: { id: snapshot.config.agentProfile.id, name: snapshot.config.agentProfile.name } }
      : {}),
    phase: snapshot.control.phase,
    ...(hasActionTurn ? { actionTurn: {
      turnId: actionTurn.turnId,
      ...(actionTurn.sourceCommandId ? { sourceCommandId: actionTurn.sourceCommandId } : {}),
      sequence: actionTurn.createdAtSeq,
      settled: ["completedSuccess", "completedInterrupted", "error"].includes(snapshot.control.phase) &&
        (snapshot.queue?.items.length ?? 0) === 0 && !hasBackgroundWork && snapshot.control.activeWorks.length === 0,
    } } : {}),
    // A draft whose submitted first input waits in the durable queue (worktree setup not ready) is a
    // persisted task, not an unsent draft (specs/worktrees.md). No text or count is carried.
    ...(snapshot.control.phase === "draft" && snapshot.queue.items.length > 0
      ? { hasQueuedInput: true as const }
      : {}),
    // The source of truth is control.sessionEnded (after a successful round receives true, it does not mean it has been deleted).
    sessionEnded: snapshot.control.sessionEnded,
    hasBackgroundWork,
    ...(workflowActivity === undefined ? {} : { workflowActivity }),
    // Agent Manager row (specs/agent-manager.md): bounded, no prompt, tool input or output.
    activity: deriveSessionActivitySummary(snapshot),
    ...(pendingInteraction ? { pendingInteraction } : {}),
    ...(permissionCount > 0 || userInputCount > 0
      ? {
          pendingInteractionSummary: {
            permissionCount,
            userInputCount,
          },
        }
      : {}),
    ...(snapshot.goal ? { goalStatus: snapshot.goal.status } : {}),
    ...(foregroundSubagentCount > 0
      ? { parkedOnSubagents: true as const, activeSubagentCount: foregroundSubagentCount }
      : {}),
    lastActivityAt: extra.lastActivityAt,
    ...(lastAssistantPreview ? { lastAssistantPreview } : {}),
    createdAt: extra.createdAt,
  };
}

/** The two summaries have equal value (conflation: equal values produce no delta). */
function summariesEqual(a: SessionSummary, b: SessionSummary): boolean {
  return (
    a.sessionId === b.sessionId &&
    a.workspaceId === b.workspaceId &&
    a.parentSessionId === b.parentSessionId &&
    a.title === b.title &&
    a.titleSource === b.titleSource &&
    a.origin === b.origin &&
    JSON.stringify(a.agentProfile ?? null) === JSON.stringify(b.agentProfile ?? null) &&
    a.phase === b.phase &&
    a.actionTurn?.turnId === b.actionTurn?.turnId &&
    a.actionTurn?.sequence === b.actionTurn?.sequence &&
    a.actionTurn?.sourceCommandId === b.actionTurn?.sourceCommandId &&
    a.actionTurn?.settled === b.actionTurn?.settled &&
    a.hasQueuedInput === b.hasQueuedInput &&
    a.sessionEnded === b.sessionEnded &&
    a.hasBackgroundWork === b.hasBackgroundWork &&
    // phase turns to / settlement / the number of agents in the runner never changes; conflation absorbs it, but the case where only its node changes is here
    // (In the real system, it is lastActivityAt advance and production — that is the fact of activity, meaning is unchanged).
    JSON.stringify(a.workflowActivity ?? null) === JSON.stringify(b.workflowActivity ?? null) &&
    sessionActivitySummariesEqual(a.activity, b.activity) &&
    JSON.stringify(a.pendingInteraction ?? null) === JSON.stringify(b.pendingInteraction ?? null) &&
    a.pendingInteractionSummary?.permissionCount === b.pendingInteractionSummary?.permissionCount &&
    a.pendingInteractionSummary?.userInputCount === b.pendingInteractionSummary?.userInputCount &&
    a.goalStatus === b.goalStatus &&
    a.providerBrand === b.providerBrand &&
    a.startupPhase === b.startupPhase &&
    a.parkedOnSubagents === b.parkedOnSubagents &&
    a.activeSubagentCount === b.activeSubagentCount &&
    a.lastActivityAt === b.lastActivityAt &&
    a.lastAssistantPreview === b.lastAssistantPreview &&
    a.createdAt === b.createdAt
  );
}

/**
 * a workspace of sessions-index The Agreement: Map<sessionId, SessionSummary> +
 * upsert/remove delta The creation ( conflation key = sessionId).
 */
export class SessionsIndexProjection {
  private readonly summaries = new Map<string, SessionSummary>();

  constructor(
    readonly workspaceId: string,
    readonly logEpoch: string,
  ) {}

  /** Update with some session snapshot Update it summary; The change returns upsert delta, Otherwise is empty. */
  upsertFromConversation(
    snapshot: ConversationSnapshot,
    extra: Omit<SessionSummaryDeriveExtra, "workspaceId">,
  ): SessionsIndexDelta[] {
    const summary = deriveSessionSummary(snapshot, {
      workspaceId: this.workspaceId,
      ...extra,
    });
    const prev = this.summaries.get(summary.sessionId);
    // The defence level ( stored→live Replacement window: Cold recovery live projected in hydration Complete
    // meta beforehand title for the empty, record time may be resume reset — store in the seed
    // The stable fields cannot be covered by downward values (or the side bar is displayed as"Original Session Disappeared and New Tasked").
    if (prev) {
      // The sessions-index read side distinguishes "save"/"protocol physical title" and "user rename".
      // Cold recovery live projected in hydration It may only be completed default/generated Title: The Old seed If it is already
      // custom, This type of automatic title cannot be lowered, otherwise the side bar will flash the user’s manual title back to the title.
      if (prev.titleSource === "custom" && summary.titleSource !== "custom") {
        summary.title = prev.title;
        summary.titleSource = prev.titleSource;
      } else if (!summary.title && prev.title) {
        summary.title = prev.title;
        // previous store seed of titleSource Cold project; Cold project
        // default is only a temporary value. Keep the title and keep the "field missing" state when keeping it.
        // summariesEqual There will be no product change upsert.
        if (prev.titleSource === undefined) {
          delete summary.titleSource;
        } else {
          summary.titleSource = prev.titleSource;
        }
      }
      if (prev.createdAt > 0 && summary.createdAt > prev.createdAt) {
        summary.createdAt = prev.createdAt;
      }
      if (!summary.lastAssistantPreview && prev.lastAssistantPreview) {
        summary.lastAssistantPreview = prev.lastAssistantPreview;
      }
      // The task's profile identity is immutable; preserve it if an older or partial snapshot omits it.
      if (summary.agentProfile === undefined && prev.agentProfile !== undefined) {
        summary.agentProfile = prev.agentProfile;
      }
      // A live projection whose record predates the origin field must not erase a CLI mark read from
      // the stored session (specs/composer-resume-session.md).
      if (summary.origin === undefined && prev.origin !== undefined) {
        summary.origin = prev.origin;
      }
      // Cold recovery live projected in hydration Before completed phase It is the beginning draft.
      // If there’s anything real about it, there’s no way to return it draft; If it is covered draft The base line,
      // Opening a historical task will broadcast one.” completedSuccess→draft"Purely down delta,
      // UI List line status is empty, matched workspace The list is re-examined (represented as"Open the task list to reload").
      // phase/sessionEnded/goalStatus With the window the same source, together the base line.
      if (summary.phase === "draft" && prev.phase !== "draft") {
        summary.phase = prev.phase;
        // The flag describes a draft only; the restored phase is already listed.
        delete summary.hasQueuedInput;
        summary.sessionEnded = prev.sessionEnded;
        if (summary.goalStatus === undefined && prev.goalStatus !== undefined) {
          summary.goalStatus = prev.goalStatus;
        }
        // The hydrating projection has no usage or model yet either.
        if (prev.activity !== undefined) summary.activity = prev.activity;
      }
    }
    if (prev && summariesEqual(prev, summary)) return [];
    this.summaries.set(summary.sessionId, summary);
    return [{ op: "session.upserted", session: summary }];
  }

  /** Put directly into one summary (Cold start/none live projection of store of the meeting). */
  seed(summary: SessionSummary): void {
    this.summaries.set(summary.sessionId, summary);
  }

  /**
   * Compatibility after migration store Re-read only supplemented missing summary; already exists live/seed The state cannot be covered by the default cold storage.
   * return delta of publisher advance seq, And notify the already online list subscribers.
   */
  insertSeedIfMissing(summary: SessionSummary): SessionsIndexDelta[] {
    if (this.summaries.has(summary.sessionId)) return [];
    this.summaries.set(summary.sessionId, summary);
    return [{ op: "session.upserted", session: summary }];
  }

  /** Remove a session; hits return remove delta. */
  remove(sessionId: string): SessionsIndexDelta[] {
    if (!this.summaries.has(sessionId)) return [];
    this.summaries.delete(sessionId);
    return [{ op: "session.removed", sessionId }];
  }

  has(sessionId: string): boolean {
    return this.summaries.has(sessionId);
  }

  /** The full number of photos ( sessions Unregularity, ordering is client logic). */
  getSnapshot(): SessionsIndexSnapshot {
    return {
      protocolVersion: 1,
      workspaceId: this.workspaceId,
      logEpoch: this.logEpoch,
      sessions: [...this.summaries.values()],
    };
  }
}
