// ── Compatibility with the legacy protocol (transitional period)──────────────────────────────
// The remaining 11 exports: the target iteration/view message projection function.
// Consumers: orvletTaskServiceAdapter/orvletSessionProjection/orvletTaskIndexSyncer,
// CLI bootstrap session-mapper. textFromOrvletMessageParts has moved
// orvlet-protocol-legacy-types.ts (this file shares the lifecycle of the old projector stack).
import type { OrvletSessionGoal } from "./orvlet-protocol/index.js";
import { getConversationMessageProjectionPolicy } from "./conversation-message-projection-policy.js";
import {
  type OrvletMessageWithParts,
  textFromOrvletMessageParts,
} from "./orvlet-protocol-legacy-types.js";

const GOAL_CONTINUATION_REMINDER_PREFIX = '<system-reminder source="goal-continuation">';
const GOAL_CONTINUATION_TEXT_MARKER = "Continue working toward the active session goal.";
const GOAL_STATE_TEXT_MARKER = "Current session goal state";
const SUBAGENT_MESSAGE_SOURCE = "subagent_message";

export function isOrvletGoalContinuationReminderText(text: string): boolean {
  const normalized = text.trimStart();
  if (normalized.startsWith(GOAL_CONTINUATION_REMINDER_PREFIX)) {
    return true;
  }
  return (
    normalized.startsWith("<system-reminder>") && normalized.includes(GOAL_CONTINUATION_TEXT_MARKER)
  );
}

export function isOrvletGoalContinuationReminderMessage(message: OrvletMessageWithParts): boolean {
  return (
    message.info.role === "user" &&
    (message.info.source === "goal-continuation" ||
      String(message.info.metadata?.["source"] ?? "") === "goal-continuation" ||
      isOrvletGoalContinuationReminderText(textFromOrvletMessageParts(message.parts)))
  );
}

export function isOrvletGoalStateReminderText(text: string): boolean {
  const normalized = text.trimStart();
  return normalized.startsWith("<system-reminder>") && normalized.includes(GOAL_STATE_TEXT_MARKER);
}

export function isOrvletGoalModelOnlyReminderMessage(message: OrvletMessageWithParts): boolean {
  return (
    message.info.role === "user" &&
    (isOrvletGoalContinuationReminderMessage(message) ||
      isOrvletGoalStateReminderText(textFromOrvletMessageParts(message.parts)))
  );
}

export function isOrvletModelOnlySyntheticUserMessage(message: OrvletMessageWithParts): boolean {
  if (
    message.info.role === "user" &&
    (String(message.info.source ?? "") === SUBAGENT_MESSAGE_SOURCE ||
      String(message.info.metadata?.["source"] ?? "") === SUBAGENT_MESSAGE_SOURCE ||
      message.parts.some(
        (part) =>
          part.type === "text" &&
          String(part.metadata?.["source"] ?? "") === SUBAGENT_MESSAGE_SOURCE,
      ))
  ) {
    return true;
  }
  const policy = getConversationMessageProjectionPolicy(message);
  return policy === "providerContextOnly" || policy === "hiddenSynthetic";
}

export function isOrvletCompactSummaryMessage(message: OrvletMessageWithParts): boolean {
  return (
    message.info.role === "user" &&
    message.parts.some((part) => {
      if (part.type !== "compaction") {
        return false;
      }
      const timelineStatus = part.metadata?.["timelineStatus"];
      // A compact summary user message is the model's compressed version of the input below, not what the user actually sees.
      // To actually render the timeline, lifecycle parts carry timelineStatus and are carried by the assistant message.
      return typeof timelineStatus !== "string";
    })
  );
}

export function getOrvletUserVisibleMessages(
  messages: readonly OrvletMessageWithParts[],
  _options: { target?: OrvletSessionGoal | null } = {},
): OrvletMessageWithParts[] {
  const visibleMessages: OrvletMessageWithParts[] = [];
  for (const message of messages) {
    if (isOrvletModelOnlySyntheticUserMessage(message) || isOrvletCompactSummaryMessage(message)) {
      // /goal Running, Background Task, Child agent, rewind Notification and compact summary
      // All runtime injections into the model are continuations of the above, not real user queries; they must be filtered out of the display.
      // Avoid rendering quick screen/remote-control recovery into the user's right-side bubble or the shutdown timeline location.
      continue;
    }
    visibleMessages.push(message);
  }
  return visibleMessages;
}

export function getOrvletGoalIterationByAssistantMessageId(
  messages: readonly OrvletMessageWithParts[],
  options: { maxGoalIteration?: number; target?: OrvletSessionGoal | null } = {},
): Map<string, number> {
  const target = options.target ?? null;
  if (!target) {
    return new Map();
  }

  const iterationByAssistantId = new Map<string, number>();
  const sortedMessages = [...messages].sort(compareOrvletMessagesByCreatedTime);
  const inactiveAt = target.status === "active" ? null : target.updatedAt;
  let currentIteration = 0;
  let pendingVisibleGoalUserIteration = false;

  for (const message of sortedMessages) {
    if (message.info.role === "user") {
      if (isOrvletGoalContinuationReminderMessage(message)) {
        // The goal boundary only comes from Continue/source=goal-continuation;
        // The current session goal state is a status indication repeatedly injected within the same round, so the iteration count cannot be advanced here.
        currentIteration += 1;
        pendingVisibleGoalUserIteration = false;
        continue;
      }
      if (isVisibleRealGoalUserMessage(message, target)) {
        // The new protocol will be permanent for both the /goal entry point and the model-only continuation.
        // Visible entries are only for the old shortcut continuation; the first limit cannot continue to overload two rounds.
        pendingVisibleGoalUserIteration = true;
      }
      continue;
    }

    if (message.info.role !== "assistant") {
      continue;
    }
    if (inactiveAt !== null && message.info.time.created > inactiveAt) {
      // After a goal stops or completes, subsequent queries in the same session must not inherit the finished goal's iteration state.
      // Otherwise, responses appear as if still iterating under the completed goal.
      continue;
    }
    if (pendingVisibleGoalUserIteration) {
      currentIteration += 1;
      pendingVisibleGoalUserIteration = false;
    }
    if (currentIteration === 0 && message.info.time.created >= target.createdAt) {
      // Historical sessions may have created goals without a visible /goal bubble, or with timestamps preceding target.createdAt.
      // Advance to iteration 1 on the first assistant message following goal creation so it correctly reflects active goal progress.
      currentIteration = 1;
    }
    if (currentIteration > 0) {
      // Bound the iteration index to maxGoalIteration to prevent displaying iterations beyond the configured limit.
      const boundedIteration =
        options.maxGoalIteration && options.maxGoalIteration > 0
          ? Math.min(currentIteration, options.maxGoalIteration)
          : currentIteration;
      iterationByAssistantId.set(message.info.messageId, boundedIteration);
    }
  }

  return iterationByAssistantId;
}

export interface OrvletGoalIterationCountTimelineItem {
  goalIteration?: number;
  status: "started" | "completed" | "failed_closed" | "cancelled";
  verification?: { passed?: boolean | null } | null;
}

export function getOrvletGoalActiveIterationCount(input: {
  targetStatus?: string | null;
  timeline?: readonly OrvletGoalIterationCountTimelineItem[] | null;
}): number {
  if (!input.targetStatus) {
    return 0;
  }
  const timeline = input.timeline ?? [];
  if (timeline.length === 0) {
    return 1;
  }
  const latest = timeline[timeline.length - 1];
  if (!latest) {
    return 1;
  }
  const latestIteration = latest.goalIteration ?? timeline.length;
  if (latest.status === "started") {
    return latestIteration;
  }
  if (
    (latest.status === "completed" && latest.verification?.passed === true) ||
    input.targetStatus === "complete"
  ) {
    return latestIteration;
  }
  if (input.targetStatus !== "active") {
    // stop We will first take target changed paused, Again the running verifier The receipt is cancelled.
    // non- active The goal is not automatic, it is not possible cancelled/failed verifier Pre-project to the next round.
    return latestIteration;
  }
  return latestIteration + 1;
}

function compareOrvletMessagesByCreatedTime(
  left: OrvletMessageWithParts,
  right: OrvletMessageWithParts,
) {
  const diff = left.info.time.created - right.info.time.created;
  if (diff !== 0) {
    return diff;
  }
  return left.info.messageId.localeCompare(right.info.messageId);
}

function isVisibleRealGoalUserMessage(message: OrvletMessageWithParts, target: OrvletSessionGoal) {
  if (
    message.info.role !== "user" ||
    getConversationMessageProjectionPolicy(message) !== "realUserInput"
  ) {
    return false;
  }

  const createdAt = message.info.time.created;
  const nearGoalStart = createdAt >= target.createdAt - 30_000;
  if (!nearGoalStart) {
    return false;
  }

  return true;
}

export function resolveOrvletVisibleSessionTitle(input: {
  title?: string;
  messages: readonly OrvletMessageWithParts[];
  target?: OrvletSessionGoal | null;
  fallback?: string;
}): string {
  const normalizedTitle = input.title?.trim() ?? "";
  if (
    normalizedTitle &&
    !isOrvletGoalContinuationReminderText(normalizedTitle) &&
    !isOrvletGoalStateReminderText(normalizedTitle)
  ) {
    return normalizedTitle;
  }

  const firstUser = input.messages.find(
    (message) =>
      message.info.role === "user" &&
      getConversationMessageProjectionPolicy(message) === "realUserInput" &&
      !isOrvletGoalModelOnlyReminderMessage(message),
  );
  const firstUserText = textFromOrvletMessageParts(firstUser?.parts ?? []).trim();
  if (firstUserText) {
    return firstUserText.slice(0, 80);
  }

  const objective = input.target?.objective.trim() ?? "";
  if (objective) {
    return objective.slice(0, 80);
  }

  return input.fallback ?? "New session";
}
