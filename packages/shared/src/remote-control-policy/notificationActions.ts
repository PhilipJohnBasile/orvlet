// Answering a task from a notification (specs/native-desktop-edges.md, "Actionable notifications").
// The renderer re-validates every action against the task's current snapshot and answers only with
// what the Agent Manager may send: the first primary one-time allow or deny, or a plain free-text
// reply. Full access, "always" rules, custom options, high-risk approvals and structured questions
// open the task instead. Pure.
import type { TaskNotificationAction, TaskNotificationActions } from "@orvlet/shared";
import type {
  ConversationSnapshot,
  PendingInteraction,
  PermissionRequestPayload,
  UserInputRequestPayload,
} from "@orvlet/shared/orvlet-protocol-v4";
import { classifyHighRiskApproval } from "./approvalUserVerification.js";
import { resolvePermissionShortcutOption } from "./permissionRequest.js";
import {
  pendingPermissionToLegacyRequest,
  pendingUserInputToElicitationRequest,
} from "./pendingInteractionAdapter.js";

type PermissionInteraction = PendingInteraction & { payload: PermissionRequestPayload };
type UserInputInteraction = PendingInteraction & { payload: UserInputRequestPayload };

export type NotificationActionDecision =
  | {
      kind: "resolveInteraction";
      interactionId: string;
      answer: { optionId: string } | { freeText: string };
    }
  | { kind: "sendText"; text: string }
  | { kind: "open" }
  | { kind: "stale" };

function isPlanApproval(payload: UserInputRequestPayload): boolean {
  if (payload.toolName?.trim().toLowerCase() === "exitplanmode") return true;
  const schema = payload.schema;
  return (
    typeof schema === "object" &&
    schema !== null &&
    ((schema as Record<string, unknown>).interaction === "plan_approval" ||
      (schema as Record<string, unknown>).toolName === "ExitPlanMode")
  );
}

/** A question a notification can answer with typed text: free text, not secret, no form, no plan. */
export function canReplyToQuestionFromNotification(
  sessionId: string,
  interaction: UserInputInteraction,
): boolean {
  const payload = interaction.payload;
  return (
    payload.freeText &&
    payload.sensitive !== true &&
    !isPlanApproval(payload) &&
    (payload.questions?.length ?? 0) === 0 &&
    pendingUserInputToElicitationRequest(sessionId, interaction) === null
  );
}

/** The one-time options a notification may use for this approval (never Full access or "always"). */
export function resolveNotificationApprovalOptions(
  sessionId: string,
  interaction: PermissionInteraction,
): { approve: string | null; deny: string | null } {
  const options = pendingPermissionToLegacyRequest(sessionId, interaction).options;
  const approve = resolvePermissionShortcutOption(options, "approve");
  const deny = resolvePermissionShortcutOption(options, "deny");
  const highRisk =
    approve !== null &&
    classifyHighRiskApproval({
      option: approve,
      toolInput: interaction.payload.detail,
      policyReason: interaction.payload.summary,
    }) !== null;
  return { approve: approve && !highRisk ? approve.optionId : null, deny: deny?.optionId ?? null };
}

/** Actions to offer on the notification of a pending interaction whose details are known. */
export function notificationActionsForInteraction(
  sessionId: string,
  interaction: PendingInteraction,
): TaskNotificationActions | undefined {
  if (interaction.payload.kind === "permission") {
    const options = resolveNotificationApprovalOptions(sessionId, {
      ...interaction,
      payload: interaction.payload,
    });
    if (!options.approve && !options.deny) return undefined;
    return {
      ...(options.approve ? { approve: true } : {}),
      ...(options.deny ? { deny: true } : {}),
    };
  }
  if (interaction.payload.kind === "userInput") {
    return canReplyToQuestionFromNotification(sessionId, {
      ...interaction,
      payload: interaction.payload,
    })
      ? { reply: true }
      : undefined;
  }
  return undefined;
}

export function decideNotificationAction(
  action: TaskNotificationAction,
  snapshot: ConversationSnapshot,
): NotificationActionDecision {
  const text = action.text?.trim() ?? "";
  if (action.action === "reply" && !action.requestId) {
    // A finished task: the reply is its next message.
    return text ? { kind: "sendText", text } : { kind: "open" };
  }
  const interaction = snapshot.pendingInteractions.find(
    (candidate) => candidate.interactionId === action.requestId,
  );
  if (!interaction) return { kind: "stale" };

  if (action.action === "reply") {
    if (interaction.payload.kind !== "userInput" || !text) return { kind: "open" };
    const question = { ...interaction, payload: interaction.payload };
    return canReplyToQuestionFromNotification(snapshot.sessionId, question)
      ? { kind: "resolveInteraction", interactionId: interaction.interactionId, answer: { freeText: text } }
      : { kind: "open" };
  }

  if (interaction.payload.kind !== "permission") return { kind: "open" };
  const options = resolveNotificationApprovalOptions(snapshot.sessionId, {
    ...interaction,
    payload: interaction.payload,
  });
  const optionId = action.action === "approve" ? options.approve : options.deny;
  return optionId
    ? { kind: "resolveInteraction", interactionId: interaction.interactionId, answer: { optionId } }
    : { kind: "open" };
}
