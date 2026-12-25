import type { OrvletMessageWithParts } from "./orvlet-protocol-legacy-types.js";
import { textFromOrvletMessageParts } from "./orvlet-protocol-legacy-types.js";
import type { OrvletStreamEvent } from "./orvlet-task-types-core.js";

export interface OrvletBackgroundTaskNotificationInfo {
  error?: string;
  outputFile?: string;
  result?: string;
  status?: string;
  summary?: string;
  taskId?: string;
}

export function parseOrvletBackgroundTaskNotificationText(
  text: string | undefined,
): { notification: OrvletBackgroundTaskNotificationInfo; toolUseId: string } | null {
  const trimmed = text?.trim();
  if (!trimmed?.startsWith("<task-notification>")) {
    return null;
  }
  const toolUseId = readTaskNotificationTag(trimmed, "tool-use-id");
  if (!toolUseId) {
    return null;
  }
  return {
    toolUseId,
    notification: {
      error: readTaskNotificationTag(trimmed, "error"),
      outputFile: readTaskNotificationTag(trimmed, "output-file"),
      result: readTaskNotificationTag(trimmed, "result"),
      status: readTaskNotificationTag(trimmed, "status"),
      summary: readTaskNotificationTag(trimmed, "summary"),
      taskId: readTaskNotificationTag(trimmed, "task-id"),
    },
  };
}

export function collectOrvletBackgroundTaskNotificationsByToolUseId(
  messages: readonly OrvletMessageWithParts[],
): Map<string, OrvletBackgroundTaskNotificationInfo> {
  const notifications = new Map<string, OrvletBackgroundTaskNotificationInfo>();
  for (const message of messages) {
    if (message.info.role !== "user") {
      continue;
    }
    const parsed = parseOrvletBackgroundTaskNotificationText(
      textFromOrvletMessageParts(message.parts),
    );
    if (!parsed) {
      continue;
    }
    notifications.set(parsed.toolUseId, parsed.notification);
  }
  return notifications;
}

export function orvletBackgroundTaskNotificationToolUpdateStatus(
  status: string | undefined,
): Extract<
  Extract<OrvletStreamEvent, { type: "tool_call_update" }>["status"],
  "completed" | "failed" | "stopped"
> {
  if (status === "failed" || status === "lost") {
    return "failed";
  }
  // task-notification of killed/stopped They say they are stopped and cannot be broken completed.
  if (status === "stopped" || status === "killed") {
    return "stopped";
  }
  return "completed";
}

export function attachOrvletBackgroundTaskNotificationToRaw(
  raw: unknown,
  notification: OrvletBackgroundTaskNotificationInfo | undefined,
): unknown {
  if (!notification) {
    return raw;
  }
  const record = asPlainRecord(raw);
  const meta = asPlainRecord(record._meta);
  const orvlet = asPlainRecord(meta.orvlet);
  return {
    ...record,
    _meta: {
      ...meta,
      orvlet: {
        ...orvlet,
        taskNotification: notification,
      },
    },
  };
}

function readTaskNotificationTag(text: string, tag: string): string | undefined {
  const match = text.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "u"));
  const value = match?.[1]?.trim();
  return value ? decodeTaskNotificationXmlText(value) : undefined;
}

function decodeTaskNotificationXmlText(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function asPlainRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
