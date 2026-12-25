// Message-source trigger types, normalization and the private Slack delivery protocol.
import { InvalidAutomationEventTriggerError } from "./automation-event-trigger-error.js";
import { normalizeWholeTriggerSeconds } from "./automation-trigger-validation.js";

export type OrvletAutomationMessageEventTrigger =
  | {
      /** A new Inbox message in Apple Mail matches these optional filters. */
      kind: "mail-message";
      senderContains: string;
      subjectContains: string;
      pollSeconds: number;
    }
  | {
      /** A new post in a Slack channel matches these optional filters. */
      kind: "slack-channel-message";
      channelId: string;
      authorId: string;
      textContains: string;
    };

export const AUTOMATION_MESSAGE_EVENT_TRIGGER_LABELS = {
  "mail-message": "When matching Inbox mail arrives",
  "slack-channel-message": "When a matching Slack channel post arrives",
} as const;

export const MAIL_MESSAGE_DEFAULT_POLL_SECONDS = 120;
export const MAIL_MESSAGE_POLL_LIMITS = { min: 30, max: 3600 } as const;
export const MAIL_MESSAGE_FILTER_MAX_CHARS = 500;
export const SLACK_CHANNEL_ID_PATTERN = /^C[A-Z0-9]{8,24}$/u;
export const SLACK_USER_ID_PATTERN = /^[UW][A-Z0-9]{8,24}$/u;
export const SLACK_MESSAGE_FILTER_MAX_CHARS = 500;

export interface AutomationSlackChannelMessageEvent {
  channelId: string;
  messageId: string;
  senderId: string;
  sentAt: number;
  text: string;
  /** The sender is on the allowed-senders list of the Slack messaging channel that received it. */
  senderAllowed: boolean;
}

export const SLACK_MESSAGE_TS_PATTERN = /^\d{10}\.\d{1,9}$/u;

export function parseAutomationSlackChannelMessageEvent(
  value: unknown,
): AutomationSlackChannelMessageEvent | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const event = value as Record<string, unknown>;
  if (
    typeof event.channelId !== "string" || !SLACK_CHANNEL_ID_PATTERN.test(event.channelId) ||
    typeof event.messageId !== "string" || !SLACK_MESSAGE_TS_PATTERN.test(event.messageId) ||
    typeof event.senderId !== "string" || !SLACK_USER_ID_PATTERN.test(event.senderId) ||
    typeof event.sentAt !== "number" || !Number.isSafeInteger(event.sentAt) || event.sentAt <= 0 ||
    typeof event.text !== "string" || event.text.length > 40_000 ||
    typeof event.senderAllowed !== "boolean"
  ) return null;
  return {
    channelId: event.channelId,
    messageId: event.messageId,
    senderId: event.senderId,
    sentAt: event.sentAt,
    text: event.text,
    senderAllowed: event.senderAllowed,
  };
}

export function normalizeMailMessageTrigger(input: object): OrvletAutomationMessageEventTrigger {
  const record = input as { senderContains?: unknown; subjectContains?: unknown; pollSeconds?: unknown };
  const senderContains = typeof record.senderContains === "string" ? record.senderContains.trim() : "";
  const subjectContains = typeof record.subjectContains === "string" ? record.subjectContains.trim() : "";
  if (senderContains.length > MAIL_MESSAGE_FILTER_MAX_CHARS || subjectContains.length > MAIL_MESSAGE_FILTER_MAX_CHARS) {
    throw new InvalidAutomationEventTriggerError(`Mail filters must be at most ${MAIL_MESSAGE_FILTER_MAX_CHARS} characters.`);
  }
  return {
    kind: "mail-message",
    senderContains,
    subjectContains,
    pollSeconds: normalizeWholeTriggerSeconds(
      record.pollSeconds,
      MAIL_MESSAGE_DEFAULT_POLL_SECONDS,
      MAIL_MESSAGE_POLL_LIMITS,
      "Check every",
    ),
  };
}

export function normalizeSlackChannelMessageTrigger(input: object): OrvletAutomationMessageEventTrigger {
  const record = input as { channelId?: unknown; authorId?: unknown; textContains?: unknown };
  const channelId = typeof record.channelId === "string" ? record.channelId.trim().toUpperCase() : "";
  const authorId = typeof record.authorId === "string" ? record.authorId.trim().toUpperCase() : "";
  const textContains = typeof record.textContains === "string" ? record.textContains.trim() : "";
  if (!SLACK_CHANNEL_ID_PATTERN.test(channelId)) {
    throw new InvalidAutomationEventTriggerError("Enter a Slack public or private channel ID (C…).");
  }
  if (authorId && !SLACK_USER_ID_PATTERN.test(authorId)) {
    throw new InvalidAutomationEventTriggerError("Enter a Slack user ID (U… or W…).");
  }
  if (textContains.length > SLACK_MESSAGE_FILTER_MAX_CHARS) {
    throw new InvalidAutomationEventTriggerError(`Slack text filter must be at most ${SLACK_MESSAGE_FILTER_MAX_CHARS} characters.`);
  }
  return { kind: "slack-channel-message", channelId, authorId, textContains };
}

export function describeAutomationMessageEventTrigger(
  trigger: OrvletAutomationMessageEventTrigger,
): string {
  if (trigger.kind === "slack-channel-message") {
    return `${AUTOMATION_MESSAGE_EVENT_TRIGGER_LABELS[trigger.kind]}: ${trigger.channelId}`;
  }
  const filters = [trigger.senderContains && `from ${trigger.senderContains}`, trigger.subjectContains && `subject contains ${trigger.subjectContains}`].filter(Boolean);
  return `${AUTOMATION_MESSAGE_EVENT_TRIGGER_LABELS[trigger.kind]}${filters.length ? `: ${filters.join(", ")}` : ""}`;
}
