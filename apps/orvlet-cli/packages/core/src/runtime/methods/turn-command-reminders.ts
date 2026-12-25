import { formatLocalIsoDate } from "../deps.js";
import { buildDateChangeReminderBody } from "../helpers/index.js";
import { SCHEDULED_RUN_REMINDER_BODY } from "../helpers/runtime-reminders.js";
import type { ExecuteTurnOptions } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { buildReferencedSessionContextReminderBody } from "../../session-context/read-session-context.js";

export function injectDateChangeReminderIntoMessageHistory(this: AgentRuntimeInternal): void {
  const currentDate = formatLocalIsoDate(this.now());
  const previousDate = this.lastEmittedLocalDate;
  this.lastEmittedLocalDate = currentDate;

  if (!previousDate || previousDate === currentDate) {
    return;
  }

  this.messageHistory.addAttachment(
    "date_change",
    buildDateChangeReminderBody(previousDate, currentDate),
  );
}

/** A scheduled run's prompt is preceded by a note that earlier results may be stale. */
export function injectScheduledRunReminderIntoMessageHistory(this: AgentRuntimeInternal, options?: ExecuteTurnOptions): void {
  if (!options?.automationId?.trim()) return;
  this.messageHistory.addAttachment("scheduled_run", SCHEDULED_RUN_REMINDER_BODY);
}

export function injectReferencedSessionContextReminderIntoMessageHistory(
  this: AgentRuntimeInternal,
  input: string,
  options?: ExecuteTurnOptions,
): void {
  if (options?.inputVisibility === "model-only") return;
  const reminderBody = buildReferencedSessionContextReminderBody(input);
  if (!reminderBody) return;
  this.messageHistory.addAttachment("referenced_session_context", reminderBody);
}
