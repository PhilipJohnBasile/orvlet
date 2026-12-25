// Slack channel posts for automation triggers (specs/automation-mail-slack-triggers-v153-row-1406.md,
// "Ownership and delivery order"). Pure and Electron-free: decides whether a non-direct message that
// an enabled Slack messaging channel received may go to the automation scheduler, and validates it
// with the same parser the scheduler applies.
import {
  parseAutomationSlackChannelMessageEvent,
  type AutomationSlackChannelMessageEvent,
} from "@orvlet/shared";
import type { MessagingChannelConfig } from "@orvlet/shared/messaging-channels";
import type { InboundChatMessage } from "./channelConnector.js";

/**
 * A fresh post in a public or private Slack channel, with whether its sender is on this channel's
 * allowlist; null for every other message (direct and group direct messages, other platforms,
 * malformed identifiers). The caller has already rejected stale and future-dated messages.
 */
export function slackChannelPostEvent(
  channel: Pick<MessagingChannelConfig, "platform" | "allowedSenders">,
  message: InboundChatMessage,
): AutomationSlackChannelMessageEvent | null {
  if (channel.platform !== "slack" || message.direct || message.channelPost !== true || !message.messageId) return null;
  return parseAutomationSlackChannelMessageEvent({
    channelId: message.chatId,
    messageId: message.messageId,
    senderId: message.senderId,
    sentAt: message.sentAt,
    text: message.text,
    senderAllowed: channel.allowedSenders.some((sender) => sender.id === message.senderId),
  });
}
