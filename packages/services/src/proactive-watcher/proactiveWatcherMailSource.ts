// The Mail source of the proactive watcher (specs/proactive-watcher.md, "Connected sources").
// It reuses the existing read-only Apple Data Mail adapter and stores no message body in the
// watcher file; only the id, source, subject, sender line and time reach a brief.
import { APPLE_DATA_HELPER_PATH_ENV } from "@orvlet/shared";
import type { ProactiveWatcherSourceItem } from "@orvlet/shared/proactive-watcher";
import {
  createAutomationAppleMailSource,
  type AutomationAppleMailMessage,
} from "../session/automationAppleMailSource.js";
import type { ProactiveWatcherSource } from "./proactiveWatcherService.js";

export interface ProactiveMailSourceOptions {
  helperPath?: string;
  /** Inbox messages to read per check, 1–50. */
  limit?: number;
  env?: NodeJS.ProcessEnv;
}

export function proactiveWatcherMailItems(
  messages: readonly AutomationAppleMailMessage[],
  since: number,
  now: number,
): ProactiveWatcherSourceItem[] {
  return messages
    .filter((message) => message.receivedAt > since && message.receivedAt <= now)
    .map((message) => ({
      id: `mail:${message.id}`,
      source: "Mail",
      title: message.subject || "(no subject)",
      summary: `${message.sender} · ${message.mailbox}`,
      occurredAt: message.receivedAt,
      needsAttention: true,
      priority: 2,
    }));
}

export function createProactiveWatcherMailSource(options: ProactiveMailSourceOptions = {}): ProactiveWatcherSource | null {
  const helperPath = options.helperPath ?? (options.env ?? process.env)[APPLE_DATA_HELPER_PATH_ENV];
  const mail = createAutomationAppleMailSource(helperPath);
  if (!mail) return null;
  const limit = options.limit ?? 25;
  return {
    id: "mail",
    label: "Mail",
    async readItems(since, now) {
      return proactiveWatcherMailItems(await mail.listInbox(limit), since, now);
    },
    close: () => mail.close(),
  };
}
