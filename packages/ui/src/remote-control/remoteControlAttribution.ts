// "Sent from <device>" under a message sent from a paired device, and "Started from <device>" under
// the first message of a task a paired device started (specs/remote-control.md, "Attribution" and
// "On the Mac"). Main reports the command ids of device replies and starts with the window state;
// this module keeps the latest map for the conversation view. Display only; it owns no task state.
import { useSyncExternalStore } from "react";

export interface RemoteMessageSender {
  device: string;
  started: boolean;
}

let senders = new Map<string, RemoteMessageSender>();
const listeners = new Set<() => void>();

export function setRemoteMessageSenders(
  entries: ReadonlyArray<{ commandId: string; device: string; started?: boolean }>,
): void {
  const next = new Map(
    entries.map((entry) => [entry.commandId, { device: entry.device, started: entry.started === true }] as const),
  );
  if (
    next.size === senders.size &&
    [...next].every(([id, sender]) => {
      const current = senders.get(id);
      return current?.device === sender.device && current.started === sender.started;
    })
  ) {
    return;
  }
  senders = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The device a message came from, or null for a message typed on this Mac. */
export function useRemoteMessageSender(sourceCommandId: string | undefined): RemoteMessageSender | null {
  return useSyncExternalStore(
    subscribe,
    () => (sourceCommandId ? (senders.get(sourceCommandId) ?? null) : null),
    () => null,
  );
}
