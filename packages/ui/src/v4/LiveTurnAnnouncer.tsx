// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Live ARIA `aria-live="polite"` screen-reader turn and step narrator (WS-2E).
 * Announces turn transitions, tool step boundaries, approvals, and failures without flooding
 * assistive technology with per-token streaming updates.
 */
import { memo, useEffect, useRef, useState } from "react";

export type TurnStepNarrationEvent =
  | { kind: "turn_started"; taskTitle?: string }
  | { kind: "tool_started"; toolName: string; subject?: string }
  | { kind: "tool_completed"; toolName: string }
  | { kind: "tool_failed"; toolName: string; reason?: string }
  | { kind: "approval_needed"; toolName?: string }
  | { kind: "question_needed" }
  | { kind: "turn_completed"; taskTitle?: string }
  | { kind: "turn_failed"; reason?: string }
  | { kind: "turn_stopped" };

export function formatTurnStepAnnouncement(event: TurnStepNarrationEvent): string {
  const label = event.kind === "turn_started" || event.kind === "turn_completed"
    ? event.taskTitle?.trim()
    : undefined;
  switch (event.kind) {
    case "turn_started":
      return label ? `Turn started for ${label}.` : "Turn started.";
    case "tool_started":
      return event.subject?.trim()
        ? `Running ${event.toolName}: ${event.subject.trim()}.`
        : `Running ${event.toolName}.`;
    case "tool_completed":
      return `${event.toolName} completed.`;
    case "tool_failed":
      return event.reason?.trim()
        ? `${event.toolName} failed: ${event.reason.trim()}.`
        : `${event.toolName} failed.`;
    case "approval_needed":
      return event.toolName?.trim()
        ? `Approval needed for ${event.toolName.trim()}.`
        : "Approval needed.";
    case "question_needed":
      return "Input needed to continue.";
    case "turn_completed":
      return label ? `Turn completed for ${label}.` : "Turn completed.";
    case "turn_failed":
      return event.reason?.trim() ? `Turn failed: ${event.reason.trim()}.` : "Turn failed.";
    case "turn_stopped":
      return "Turn stopped.";
  }
}

export interface LiveTurnAnnouncerProps {
  /** Direct announcement text or structured turn/step event. */
  announcement?: string | null;
  event?: TurnStepNarrationEvent | null;
}

function LiveTurnAnnouncerImpl({ announcement, event }: LiveTurnAnnouncerProps) {
  const resolved = (announcement?.trim() || (event ? formatTurnStepAnnouncement(event) : "")).trim();
  const [rendered, setRendered] = useState(resolved);
  const lastRef = useRef<string>(resolved);

  useEffect(() => {
    if (!resolved || resolved === lastRef.current) return;
    lastRef.current = resolved;
    setRendered(resolved);
  }, [resolved]);

  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className="sr-only"
      data-testid="v4-live-turn-announcer"
    >
      {rendered}
    </div>
  );
}

export const LiveTurnAnnouncer = memo(LiveTurnAnnouncerImpl);
LiveTurnAnnouncer.displayName = "LiveTurnAnnouncer";
