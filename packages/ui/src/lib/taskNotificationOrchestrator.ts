import type { TaskNotificationPayload } from "@orvlet/shared";
import type {
  ConversationSnapshot,
  PendingInteraction,
  SessionPhase,
  SessionSummary,
  UserInputRequestPayload,
} from "@orvlet/shared/orvlet-protocol-v4";
import type { IntlInstance } from "@/i18n/index.js";
import {
  describePermissionRequest,
  formatPermissionSummary,
} from "@/lib/permissionPresentation.js";
import { notificationActionsForInteraction } from "@/lib/notificationActions.js";

type FormatMessage = IntlInstance["formatMessage"];

function terminalStatusForPhase(
  phase: SessionPhase,
): Extract<TaskNotificationPayload["status"], "completed" | "failed"> | null {
  if (phase === "completedSuccess" || phase === "completedInterrupted") {
    return "completed";
  }
  if (phase === "error") {
    return "failed";
  }
  return null;
}

function taskTitleBody(
  title: string,
  fallbackMessageId: string,
  formatMessage: FormatMessage,
): string {
  const trimmedTitle = title.trim();
  if (trimmedTitle) {
    return formatMessage({ id: "notification.taskWithTitle" }, { title: trimmedTitle });
  }
  return formatMessage({ id: fallbackMessageId });
}

function terminalPayloadForSession(
  session: SessionSummary,
  status: Extract<TaskNotificationPayload["status"], "completed" | "failed">,
  formatMessage: FormatMessage,
): TaskNotificationPayload {
  if (status === "completed") {
    return {
      taskId: session.sessionId,
      status,
      title: formatMessage({ id: "notification.completed" }),
      body: taskTitleBody(session.title, "notification.completedBody", formatMessage),
      // Reply sends the task its next message (specs/native-desktop-edges.md).
      actions: { reply: true },
    };
  }

  return {
    taskId: session.sessionId,
    status,
    title: formatMessage({ id: "notification.error" }),
    body: taskTitleBody(session.title, "notification.error", formatMessage),
  };
}

/** A finished turn with background commands/subagents still running is still "working": hold its terminal edge. */
export function effectiveTerminalStatus(
  session: Pick<SessionSummary, "phase" | "hasBackgroundWork">,
): ReturnType<typeof terminalStatusForPhase> {
  if (session.hasBackgroundWork) return null;
  return terminalStatusForPhase(session.phase);
}

export function collectTerminalTaskNotificationPayloads(params: {
  previousBySessionId: ReadonlyMap<string, SessionSummary>;
  sessions: readonly SessionSummary[];
  formatMessage: FormatMessage;
}): TaskNotificationPayload[] {
  const payloads: TaskNotificationPayload[] = [];
  for (const session of params.sessions) {
    const status = effectiveTerminalStatus(session);
    if (!status) continue;

    const previous = params.previousBySessionId.get(session.sessionId);
    if (!previous) continue;

    const previousStatus = effectiveTerminalStatus(previous);
    if (previousStatus === status) continue;

    payloads.push(terminalPayloadForSession(session, status, params.formatMessage));
  }
  return payloads;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPlanApprovalInteraction(payload: UserInputRequestPayload): boolean {
  if (payload.toolName === "ExitPlanMode") {
    return true;
  }
  if (!isPlainRecord(payload.schema)) {
    return false;
  }
  return (
    payload.schema.interaction === "plan_approval" || payload.schema.toolName === "ExitPlanMode"
  );
}

function pendingInteractionPayload(params: {
  snapshot: ConversationSnapshot;
  interaction: PendingInteraction;
  formatMessage: FormatMessage;
}): TaskNotificationPayload | null {
  const { snapshot, interaction, formatMessage } = params;
  const requestId = interaction.interactionId;
  const taskId = snapshot.sessionId;
  const taskTitle = snapshot.meta.title;

  // workspace Hook review The only entrance is Settings; You should not conceal it
  // permission/elicitation system notification.
  if (interaction.payload.kind === "workspaceHookReview") {
    return null;
  }

  if (interaction.payload.kind === "permission") {
    // payload.summary is the permission service's diagnostic reason ("High risk tools require
    // explicit approval"); the notification says which task waits and what it wants to do.
    return permissionNotificationPayload({
      taskId,
      requestId,
      taskTitle,
      toolName: interaction.payload.toolName,
      input: interaction.payload.detail,
      formatMessage,
      actions: notificationActionsForInteraction(taskId, interaction) ?? null,
    });
  }

  if (isPlanApprovalInteraction(interaction.payload)) {
    return {
      taskId,
      status: "elicitation_request",
      requestId,
      title: formatMessage({ id: "notification.planApprovalRequired" }),
      body: formatMessage({ id: "notification.planApprovalBody" }),
    };
  }

  const actions = notificationActionsForInteraction(taskId, interaction);
  return {
    taskId,
    status: "elicitation_request",
    requestId,
    title: formatMessage({ id: "notification.inputRequired" }),
    body:
      interaction.payload.prompt.trim() ||
      taskTitleBody(taskTitle, "notification.inputRequired", formatMessage),
    ...(actions ? { actions } : {}),
  };
}

/** Title names the task; body says what it wants to do, e.g. "Run a shell command: npm test". */
export function permissionNotificationPayload(params: {
  taskId: string;
  requestId: string;
  taskTitle: string | null | undefined;
  toolName: string | null | undefined;
  input?: unknown;
  formatMessage: FormatMessage;
  /**
   * Approve Once / Deny buttons. Omitted (the sessions index path, which does not know the
   * options) offers both; the answer is re-validated when chosen. `null` offers none.
   */
  actions?: TaskNotificationPayload["actions"] | null;
}): TaskNotificationPayload {
  const trimmedTitle = params.taskTitle?.trim();
  const presentation = describePermissionRequest({
    toolName: params.toolName,
    input: params.input,
  });
  return {
    taskId: params.taskId,
    status: "permission_request",
    requestId: params.requestId,
    title: trimmedTitle
      ? params.formatMessage({ id: "notification.permissionRequiredForTask" }, { title: trimmedTitle })
      : params.formatMessage({ id: "notification.permissionRequiredUntitled" }),
    body: formatPermissionSummary(presentation, params.formatMessage),
    ...(params.actions === null
      ? {}
      : { actions: params.actions ?? { approve: true, deny: true } }),
  };
}

/**
 * Permission notifications from the sessions index, so a task waiting in the background (another
 * task, Settings, a closed conversation pane) still notifies. The open task also reports its own
 * requests with full detail (collectPendingInteractionNotificationPayloads); the desktop main
 * process shows each request ID once, whichever source arrives first. The index carries the tool
 * name but not its input. The first observation of a workspace is a baseline so restored requests
 * do not re-notify.
 */
export function collectBackgroundPermissionNotificationPayloads(params: {
  previousBySessionId: ReadonlyMap<string, SessionSummary>;
  sessions: readonly SessionSummary[];
  formatMessage: FormatMessage;
}): TaskNotificationPayload[] {
  const payloads: TaskNotificationPayload[] = [];
  for (const session of params.sessions) {
    const pending = session.pendingInteraction;
    if (!pending || pending.kind !== "permission") continue;
    const previous = params.previousBySessionId.get(session.sessionId);
    if (!previous) continue;
    if (previous.pendingInteraction?.interactionId === pending.interactionId) continue;
    payloads.push(
      permissionNotificationPayload({
        taskId: session.sessionId,
        requestId: pending.interactionId,
        taskTitle: session.title,
        toolName: pending.toolName,
        formatMessage: params.formatMessage,
      }),
    );
  }
  return payloads;
}

export function collectPendingInteractionNotificationPayloads(params: {
  snapshot: ConversationSnapshot;
  seenRequestIds: ReadonlySet<string>;
  formatMessage: FormatMessage;
}): TaskNotificationPayload[] {
  return params.snapshot.pendingInteractions
    .filter((interaction) => !params.seenRequestIds.has(interaction.interactionId))
    .flatMap((interaction) => {
      const payload = pendingInteractionPayload({
        snapshot: params.snapshot,
        interaction,
        formatMessage: params.formatMessage,
      });
      return payload ? [payload] : [];
    });
}
