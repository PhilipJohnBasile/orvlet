import { useSyncExternalStore } from "react";
import type { IDisposable, IParser } from "@xterm/xterm";

export const TERMINAL_AGENT_NOTIFICATION_OSC_CODES = [9, 99, 777] as const;

const serverSnapshot: ReadonlySet<string> = new Set();
let pendingSessions: ReadonlySet<string> = serverSnapshot;
const listeners = new Set<() => void>();

export function getPendingTerminalAgentNotifications(): ReadonlySet<string> {
  return pendingSessions;
}

export function subscribeToTerminalAgentNotifications(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function updatePendingSessions(sessionId: string, pending: boolean): void {
  if (pendingSessions.has(sessionId) === pending) return;
  const next = new Set(pendingSessions);
  if (pending) next.add(sessionId);
  else next.delete(sessionId);
  pendingSessions = next;
  for (const listener of listeners) listener();
}

export function markTerminalAgentNeedsInput(sessionId: string): void {
  updatePendingSessions(sessionId, true);
}

export function acknowledgeTerminalAgentNeedsInput(sessionId: string): void {
  updatePendingSessions(sessionId, false);
}

export function usePendingTerminalAgentNotifications(): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribeToTerminalAgentNotifications,
    getPendingTerminalAgentNotifications,
    () => serverSnapshot,
  );
}

/** OSC 99 data is `metadata;payload`; the protocol defaults the payload kind to a title. */
function isOsc99Notification(data: string): boolean {
  const separator = data.indexOf(";");
  if (separator < 0) return false;
  const metadata = data.slice(0, separator);
  const payload = data.slice(separator + 1);
  if (payload.trim().length === 0) return false;

  const payloadKind = metadata
    .split(":")
    .find((field) => field.startsWith("p="))
    ?.slice(2);
  return payloadKind === undefined || payloadKind === "title" || payloadKind === "body";
}

/** Return true only for notification actions, excluding progress/control sequences. */
export function isTerminalAgentNotification(code: number, data: string): boolean {
  switch (code) {
    case 9:
      // OSC 9;4 is a progress indicator, including its abbreviated clear form.
      return data.trim().length > 0 && data !== "4" && !data.startsWith("4;");
    case 99:
      return isOsc99Notification(data);
    case 777:
      return data.startsWith("notify;") && data.slice("notify;".length).trim().length > 0;
    default:
      return false;
  }
}

/** Attach OSC notification and focus acknowledgement handlers to one xterm-owned session. */
export function registerTerminalAgentNotificationHandlers(
  parser: IParser,
  sessionId: string,
): IDisposable {
  let disposed = false;
  const handlers: IDisposable[] = TERMINAL_AGENT_NOTIFICATION_OSC_CODES.map((code) =>
    parser.registerOscHandler(code, (data) => {
      if (disposed || !isTerminalAgentNotification(code, data)) return false;
      markTerminalAgentNeedsInput(sessionId);
      return true;
    }),
  );

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const handler of handlers) handler.dispose();
      acknowledgeTerminalAgentNeedsInput(sessionId);
    },
  };
}
