// What a paired device may see and do (specs/remote-control.md). Pure: the task list comes from the
// Agent Manager model, a task's projection and every action decision from the task's live
// conversation snapshot. Only one-time answers are ever chosen; high-risk approvals need the Mac.
import {
  REMOTE_CONTROL_MAX_LIMIT_PROVIDERS,
  REMOTE_CONTROL_MAX_PLAN_ITEMS,
  REMOTE_CONTROL_MAX_PROPOSED_PLAN_CHARS,
  REMOTE_CONTROL_MAX_ROWS,
  REMOTE_CONTROL_MAX_SUBAGENTS,
  REMOTE_CONTROL_MAX_SUBJECT_CHARS,
  REMOTE_CONTROL_MAX_TEXT_CHARS,
  REMOTE_CONTROL_MAX_TITLE_CHARS,
  type RemoteControlActionRequest,
  type RemoteConversationItem,
  type RemotePendingRequest,
  type RemoteProviderLimit,
  type RemoteTaskDetail,
  type RemoteTaskStatus,
  withoutPrivateShellRows,
} from "@orvlet/shared";
import type { ProviderRateLimitSnapshot } from "@orvlet/shared/provider-rate-limits";
import type {
  ConversationSnapshot,
  PendingInteraction,
  PermissionRequestPayload,
  ToolCallRow,
  UserInputRequestPayload,
} from "@orvlet/shared/orvlet-protocol-v4";
import { formatAgentManagerToolName } from "./toolName.js";
import { classifyHighRiskApproval } from "./approvalUserVerification.js";
import { canReplyToQuestionFromNotification } from "./notificationActions.js";
import { describePermissionRequest, type PermissionPresentation } from "./permissionPresentation.js";
import { formatPermissionTitle } from "./permissionPresentationText.js";
import { resolvePermissionShortcutOption } from "./permissionRequest.js";
import { pendingPermissionToLegacyRequest } from "./pendingInteractionAdapter.js";
import {
  classifyRemoteApprovalCategory,
  isSecretQuestionPayload,
  projectChildThreadMeta,
  projectRemoteQuestionCard,
  validateStructuredQuestionAnswers,
} from "./remoteControlCards.js";

export type RemoteFormat = (descriptor: { id: string }, values?: Record<string, string | number>) => string;

type PermissionInteraction = PendingInteraction & { payload: PermissionRequestPayload };
type UserInputInteraction = PendingInteraction & { payload: UserInputRequestPayload };

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function oneLine(value: string, max: number): string {
  return clip(value.replace(/\s+/gu, " ").trim(), max);
}

function presentationOf(interaction: PermissionInteraction): PermissionPresentation {
  return describePermissionRequest({
    toolName: interaction.payload.toolName,
    input: interaction.payload.detail,
    reason: interaction.payload.summary,
  });
}

/**
 * The one-time options a device may use. Approving needs the Mac for a sandbox escape, a high or
 * critical risk request, a request marked high risk, Computer Use and secret files, and when there
 * is no one-time allow at all.
 */
export function resolveRemoteApproval(
  sessionId: string,
  interaction: PermissionInteraction,
): { approve: string | null; deny: string | null; needsMac: boolean } {
  const options = pendingPermissionToLegacyRequest(sessionId, interaction).options;
  const approve = resolvePermissionShortcutOption(options, "approve");
  const deny = resolvePermissionShortcutOption(options, "deny");
  const presentation = presentationOf(interaction);
  const highRisk =
    approve !== null &&
    (classifyHighRiskApproval({
      option: approve,
      toolInput: interaction.payload.detail,
      policyReason: interaction.payload.summary,
    }) !== null ||
      presentation.highRisk === true ||
      presentation.category === "computerUse" ||
      presentation.category === "secretRead");
  return {
    approve: approve && !highRisk ? approve.optionId : null,
    deny: deny?.optionId ?? null,
    needsMac: approve === null || highRisk,
  };
}

/**
 * Provider limits as a paired device may see them (row 3163): the provider's own reported windows and
 * reset times, newest observation per provider. The account reference, credential reference and HTTP
 * details are dropped.
 */
export function buildRemoteProviderLimits(snapshots: readonly ProviderRateLimitSnapshot[]): RemoteProviderLimit[] {
  const byProvider = new Map<string, ProviderRateLimitSnapshot>();
  for (const snapshot of snapshots) {
    const current = byProvider.get(snapshot.providerId);
    if (!current || Date.parse(snapshot.observedAt) > Date.parse(current.observedAt)) byProvider.set(snapshot.providerId, snapshot);
  }
  return [...byProvider.values()].slice(0, REMOTE_CONTROL_MAX_LIMIT_PROVIDERS).map((snapshot) => ({
    provider: oneLine(snapshot.providerId, 120),
    observedAt: clip(snapshot.observedAt, 40),
    windows: snapshot.windows.slice(0, 16).map((window) => ({
      name: oneLine(window.name, 64),
      ...(window.limit !== undefined ? { limit: window.limit } : {}),
      ...(window.remaining !== undefined ? { remaining: window.remaining } : {}),
      ...(window.resetAt ? { resetAt: clip(window.resetAt, 40) } : {}),
    })),
    ...(snapshot.retryAfterAt ? { retryAfterAt: clip(snapshot.retryAfterAt, 40) } : {}),
  }));
}

export function remoteStatusOf(snapshot: ConversationSnapshot): RemoteTaskStatus {
  const pending = snapshot.pendingInteractions;
  if (pending.some((interaction) => interaction.payload.kind === "permission")) return "approval";
  if (pending.some((interaction) => interaction.payload.kind === "userInput")) return "question";
  switch (snapshot.control.phase) {
    case "running":
    case "prewarming":
      return "running";
    case "error":
      return "failed";
    case "completedInterrupted":
      return "stopped";
    default:
      return snapshot.control.canStop ? "running" : "done";
  }
}

/** A follow-up is sent only to a settled task with nothing pending, so it never races a turn. */
export function remoteCanReply(snapshot: ConversationSnapshot): boolean {
  const phase = snapshot.control.phase;
  return (
    (phase === "completedSuccess" || phase === "completedInterrupted" || phase === "error") &&
    !snapshot.control.canStop &&
    snapshot.pendingInteractions.length === 0
  );
}

const TOOL_STATUS: Record<ToolCallRow["status"], Extract<RemoteConversationItem, { kind: "tool" }>["status"]> = {
  inputStreaming: "running",
  running: "running",
  pendingApproval: "waiting",
  success: "done",
  error: "failed",
  cancelled: "cancelled",
};

function projectItems(
  snapshot: ConversationSnapshot,
  includePrivateShell: boolean,
): { items: RemoteConversationItem[]; omitted: boolean } {
  const items: RemoteConversationItem[] = [];
  const rows = includePrivateShell ? snapshot.rows.window : withoutPrivateShellRows(snapshot.rows.window);
  for (const row of rows) {
    if (row.kind === "userInput") {
      if (row.origin !== "realUser") continue;
      const body = row.epilogueStart === undefined ? row.text : row.text.slice(0, row.epilogueStart);
      items.push({ kind: "user", id: row.rowId, text: clip(body.trim(), REMOTE_CONTROL_MAX_TEXT_CHARS), at: row.createdAt });
    } else if (row.kind === "assistantText") {
      if (!row.text.trim()) continue;
      items.push({
        kind: "assistant",
        id: row.rowId,
        text: clip(row.text, REMOTE_CONTROL_MAX_TEXT_CHARS),
        streaming: row.state === "streaming",
        at: row.createdAt,
      });
    } else if (row.kind === "toolCall") {
      // Name and subject only: tool output and file contents never leave the Mac.
      const subject = describePermissionRequest({ toolName: row.toolName, input: row.input }).targets[0]?.value;
      items.push({
        kind: "tool",
        id: row.rowId,
        tool: oneLine(formatAgentManagerToolName(row.toolName), REMOTE_CONTROL_MAX_TITLE_CHARS),
        ...(subject ? { subject: oneLine(subject, REMOTE_CONTROL_MAX_SUBJECT_CHARS) } : {}),
        status: TOOL_STATUS[row.status],
        at: row.createdAt,
      });
    }
  }
  const omitted =
    items.length > REMOTE_CONTROL_MAX_ROWS ||
    (snapshot.rows.firstRowId !== null && snapshot.rows.window[0]?.rowId !== snapshot.rows.firstRowId);
  return { items: items.slice(-REMOTE_CONTROL_MAX_ROWS), omitted };
}

/** Row ids of private `!!command` turns (their approvals are not described off the Mac). */
function privateShellRowIds(snapshot: ConversationSnapshot): Set<number> {
  const kept = new Set(withoutPrivateShellRows(snapshot.rows.window).map((row) => row.rowId));
  return new Set(snapshot.rows.window.filter((row) => !kept.has(row.rowId)).map((row) => row.rowId));
}

function projectPending(
  snapshot: ConversationSnapshot,
  format: RemoteFormat,
  includePrivateShell: boolean,
): RemotePendingRequest | null {
  const privateRows = includePrivateShell ? new Set<number>() : privateShellRowIds(snapshot);
  for (const interaction of snapshot.pendingInteractions) {
    if (interaction.anchorRowId !== null && privateRows.has(interaction.anchorRowId)) {
      // The approval of a private command: only that something waits on this Mac. Its real id is
      // not given out, so nothing off the Mac can answer it.
      return {
        kind: "approval",
        interactionId: PRIVATE_APPROVAL_ID,
        title: PRIVATE_APPROVAL_TITLE,
        canApprove: false,
        needsMac: true,
        canDeny: false,
        private: true,
      };
    }
    if (interaction.payload.kind === "permission") {
      const permission = { ...interaction, payload: interaction.payload };
      const presentation = presentationOf(permission);
      const options = resolveRemoteApproval(snapshot.sessionId, permission);
      const subject = presentation.targets[0]?.value;
      const childThread = projectChildThreadMeta(interaction.payload.origin);
      const approvalCategory = classifyRemoteApprovalCategory(interaction.payload.toolName, interaction.payload.summary);
      return {
        kind: "approval",
        interactionId: interaction.interactionId,
        title: oneLine(formatPermissionTitle(presentation, format), REMOTE_CONTROL_MAX_TITLE_CHARS),
        ...(subject ? { subject: clip(subject, REMOTE_CONTROL_MAX_SUBJECT_CHARS) } : {}),
        canApprove: options.approve !== null,
        needsMac: options.needsMac,
        canDeny: options.deny !== null,
        ...(childThread ? { childThread } : {}),
        ...(approvalCategory ? { approvalCategory } : {}),
      };
    }
    if (interaction.payload.kind === "userInput") {
      const question: UserInputInteraction = { ...interaction, payload: interaction.payload };
      const canAnswer = !isSecretQuestionPayload(interaction.payload) && canReplyToQuestionFromNotification(snapshot.sessionId, question);
      const card = projectRemoteQuestionCard(snapshot.sessionId, question, canAnswer);
      return {
        kind: "question",
        interactionId: interaction.interactionId,
        prompt: clip(interaction.payload.prompt, REMOTE_CONTROL_MAX_TEXT_CHARS),
        canAnswer,
        ...card,
      };
    }
  }
  return null;
}
const PRIVATE_APPROVAL_TITLE = "A private command waits for approval on the Mac";
const PRIVATE_APPROVAL_ID = "private-approval";

/** Read only the proposal's canonical input field; output and reasoning are never fallbacks. */
function proposedPlanOf(snapshot: ConversationSnapshot, includePrivateShell: boolean): string | undefined {
  const read = (input: unknown): string | undefined => {
    if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
    const plan = (input as Record<string, unknown>).plan;
    return typeof plan === "string" && plan.trim()
      ? clip(plan.trim(), REMOTE_CONTROL_MAX_PROPOSED_PLAN_CHARS)
      : undefined;
  };
  const privateRows = includePrivateShell ? new Set<number>() : privateShellRowIds(snapshot);
  for (const interaction of snapshot.pendingInteractions) {
    if (interaction.anchorRowId !== null && privateRows.has(interaction.anchorRowId)) continue;
    if (interaction.payload.kind === "userInput" && interaction.payload.toolName === "ExitPlanMode") {
      return read(interaction.payload.input);
    }
  }
  const rows = includePrivateShell ? snapshot.rows.window : withoutPrivateShellRows(snapshot.rows.window);
  const latest = rows.reduce<ToolCallRow | undefined>((found, row) => (
    row.kind === "toolCall" && row.toolName === "ExitPlanMode" && (!found || row.rowId > found.rowId) ? row : found
  ), undefined);
  if (!latest) return undefined;
  if (latest.input !== undefined) return read(latest.input);
  try { return read(JSON.parse(latest.inputText)); } catch { return undefined; }
}
export interface RemoteTaskDetailOptions {
  /**
   * Include private `!!command` turns. Only the owner's own paired remote-control device passes
   * true; every other consumer (the MCP bridge, messaging channels, Quick Entry, `/collab`) leaves
   * them out (specs/composer-context-references.md, "Sharing").
   */
  includePrivateShell?: boolean;
}
export function projectRemoteTaskDetail(
  snapshot: ConversationSnapshot,
  title: string,
  format: RemoteFormat,
  options: RemoteTaskDetailOptions = {},
): RemoteTaskDetail {
  const includePrivateShell = options.includePrivateShell === true;
  const { items, omitted } = projectItems(snapshot, includePrivateShell);
  const plan = (snapshot.plan?.items ?? [])
    .slice(0, REMOTE_CONTROL_MAX_PLAN_ITEMS)
    .map((item) => ({ text: oneLine(item.content, 300), status: item.status }))
    .filter((item) => item.text.length > 0);
  const subagents = (snapshot.subagents?.running ?? []).slice(0, REMOTE_CONTROL_MAX_SUBAGENTS).map((agent) => ({
    name: oneLine(agent.title || agent.subagentType, 120),
    status: agent.status,
  }));
  const queued = snapshot.queue?.items.length ?? 0;
  const proposedPlan = proposedPlanOf(snapshot, includePrivateShell);
  return {
    taskId: snapshot.sessionId,
    title: oneLine(snapshot.meta.title || title, REMOTE_CONTROL_MAX_TITLE_CHARS),
    status: remoteStatusOf(snapshot),
    canStop: snapshot.control.canStop,
    canReply: remoteCanReply(snapshot),
    items,
    olderItemsOmitted: omitted,
    pending: projectPending(snapshot, format, includePrivateShell),
    ...(proposedPlan ? { proposedPlan } : {}),
    ...(plan.length > 0 ? { plan } : {}),
    ...(subagents.length > 0 ? { subagents } : {}),
    ...(queued > 0 ? { queuedMessages: Math.min(queued, 1000) } : {}),
  };
}

export type RemoteActionDecision =
  | {
      kind: "resolveInteraction";
      interactionId: string;
      answer: { optionId: string } | { freeText: string } | { action: "accept"; content: Record<string, unknown> };
    }
  | { kind: "sendText"; text: string }
  | { kind: "stop"; expectedForegroundExecutionId?: string }
  | { kind: "refused"; message: string }
  | { kind: "stale"; message: string };

/**
 * Re-validates a device's action against the live snapshot. Answering a request of a private
 * `!!command` turn is refused unless the caller is the owner's paired device (`includePrivateShell`).
 */
export function decideRemoteAction(
  request: RemoteControlActionRequest,
  snapshot: ConversationSnapshot,
  privacy: RemoteTaskDetailOptions = {},
): RemoteActionDecision {
  const text = request.text?.trim() ?? "";
  if (request.action === "stop") {
    if (!snapshot.control.canStop) return { kind: "stale", message: "The task is not running." };
    const executionId = snapshot.control.activeWorks.find((work) => work.foregroundExecutionId)?.foregroundExecutionId;
    return executionId ? { kind: "stop", expectedForegroundExecutionId: executionId } : { kind: "stop" };
  }
  if (request.action === "reply") {
    if (!text) return { kind: "refused", message: "Type a message first." };
    return remoteCanReply(snapshot)
      ? { kind: "sendText", text }
      : { kind: "refused", message: "You can reply when the task has finished. Stop it first, or use your Mac." };
  }
  const interaction = snapshot.pendingInteractions.find(
    (candidate) => candidate.interactionId === request.interactionId,
  );
  if (!interaction) return { kind: "stale", message: "This request was already answered." };
  if (
    privacy.includePrivateShell !== true &&
    interaction.anchorRowId !== null &&
    privateShellRowIds(snapshot).has(interaction.anchorRowId)
  ) {
    return { kind: "refused", message: "Answer this private command on your Mac." };
  }
  if (request.action === "answer") {
    if (interaction.payload.kind !== "userInput") return { kind: "refused", message: "That request is not a question." };
    const question: UserInputInteraction = { ...interaction, payload: interaction.payload };
    if (isSecretQuestionPayload(interaction.payload)) {
      return { kind: "refused", message: "Secrets are never sent from a phone. Enter this secret on your Mac." };
    }
    if (request.answers) {
      const checked = validateStructuredQuestionAnswers(snapshot.sessionId, question, request.answers, text || undefined);
      if (!checked.ok) return { kind: "refused", message: checked.message };
      return {
        kind: "resolveInteraction",
        interactionId: interaction.interactionId,
        answer: { action: "accept", content: checked.content },
      };
    }
    if (!text || !canReplyToQuestionFromNotification(snapshot.sessionId, question)) {
      return { kind: "refused", message: "Answer this question on your Mac." };
    }
    return { kind: "resolveInteraction", interactionId: interaction.interactionId, answer: { freeText: text } };
  }
  if (interaction.payload.kind !== "permission") {
    return { kind: "refused", message: "That request is not an approval." };
  }
  const options = resolveRemoteApproval(snapshot.sessionId, { ...interaction, payload: interaction.payload });
  const optionId = request.action === "approve" ? options.approve : options.deny;
  if (!optionId) {
    return {
      kind: "refused",
      message: request.action === "approve" ? "Approve on your Mac. This request needs to be approved there." : "This request cannot be denied from here.",
    };
  }
  return { kind: "resolveInteraction", interactionId: interaction.interactionId, answer: { optionId } };
}
