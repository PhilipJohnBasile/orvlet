// The Messages (chat) source of the proactive watcher (specs/proactive-watcher.md, "Connected
// sources"). It reads the existing read-only Apple Data Messages tools and keeps only the chat
// id, sender, time and a bounded excerpt; never the full conversation.
import { APPLE_DATA_HELPER_PATH_ENV } from "@orvlet/shared";
import type { ProactiveWatcherSourceItem } from "@orvlet/shared/proactive-watcher";
import { asRecord, createAppleDataMcpClient } from "../apple-connectors/appleDataMcpClient.js";
import type { ProactiveWatcherSource } from "./proactiveWatcherService.js";

export interface ProactiveChatMessage {
  chatId: number;
  chatName?: string;
  sender: string;
  text: string;
  sentAt: number;
}

export interface ProactiveMessagesSourceOptions {
  helperPath?: string;
  chats?: number;
  messages?: number;
  env?: NodeJS.ProcessEnv;
}

const SUMMARY_MAX = 300;

export function proactiveWatcherMessageItems(
  messages: readonly ProactiveChatMessage[],
  since: number,
  now: number,
): ProactiveWatcherSourceItem[] {
  return messages
    .filter((message) => message.sentAt > since && message.sentAt <= now)
    .map((message) => ({
      id: `messages:${message.chatId}:${message.sentAt}:${hash(message.text)}`,
      source: "Messages",
      title: message.chatName ? `${message.sender} in ${message.chatName}` : message.sender,
      summary: message.text.slice(0, SUMMARY_MAX),
      occurredAt: message.sentAt,
      needsAttention: true,
      priority: 2,
    }));
}

export function createProactiveWatcherMessagesSource(
  options: ProactiveMessagesSourceOptions = {},
): ProactiveWatcherSource | null {
  const helperPath = options.helperPath ?? (options.env ?? process.env)[APPLE_DATA_HELPER_PATH_ENV];
  if (!helperPath?.trim()) return null;
  const client = createAppleDataMcpClient({
    helperPath: helperPath.trim(),
    connectors: ["messages"],
    label: "Messages",
    clientName: "orvlet-proactive-watcher-messages",
  });
  const chats = options.chats ?? 20;
  const perChat = options.messages ?? 20;
  return {
    id: "messages",
    label: "Messages",
    async readItems(since, now) {
      const listed = await client.callTool("messages_list_chats", { limit: chats });
      const chatsFound = Array.isArray(listed.chats) ? listed.chats.map(asRecord) : [];
      const found: ProactiveChatMessage[] = [];
      for (const chat of chatsFound) {
        const chatId = typeof chat.chat_id === "number" && chat.chat_id > 0 ? Math.trunc(chat.chat_id) : NaN;
        if (!Number.isFinite(chatId)) continue;
        const lastAt = typeof chat.last_message_at === "string" ? Date.parse(chat.last_message_at) : NaN;
        // A chat whose newest message predates this check cannot contribute a new item.
        if (Number.isFinite(lastAt) && lastAt <= since) continue;
        const read = await client.callTool("messages_read", { chat_id: chatId, limit: perChat });
        const chatName = typeof chat.name === "string" && chat.name.trim() ? chat.name.trim().slice(0, 200) : undefined;
        for (const raw of Array.isArray(read.messages) ? read.messages : []) {
          const message = asRecord(raw);
          if (message.from_me === true) continue;
          const sender = typeof message.sender === "string" ? message.sender.trim().slice(0, 200) : "";
          const text = typeof message.text === "string" ? message.text.slice(0, SUMMARY_MAX) : "";
          const sentAt = typeof message.date === "string" ? Date.parse(message.date) : NaN;
          if (!sender || !text.trim() || !Number.isFinite(sentAt) || sentAt <= 0) continue;
          found.push({ chatId, ...(chatName ? { chatName } : {}), sender, text, sentAt });
        }
      }
      return proactiveWatcherMessageItems(found, since, now);
    },
    close: () => client.close(),
  };
}

function hash(value: string): string {
  let result = 2_166_136_261;
  for (const char of value) {
    result ^= char.codePointAt(0) ?? 0;
    result = Math.imul(result, 16_777_619) >>> 0;
  }
  return result.toString(36);
}
