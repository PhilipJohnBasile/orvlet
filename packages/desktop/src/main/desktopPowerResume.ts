// Sleep and wake (specs/interrupted-turns.md, "Sleep"). Main owns the OS power events but no task
// state: it remembers when the Mac went to sleep and, on wake, tells every window's Local Host. The
// Host forwards the wake to its agent processes, which own the running turns.
import { HostMessageTypes } from "@orvlet/shared";

export interface PowerResumedHostMessage {
  type: typeof HostMessageTypes.PowerResumed;
  resumedAtMs: number;
  suspendedAtMs?: number;
}

interface HostPort {
  postMessage(message: PowerResumedHostMessage): void;
}

export interface PowerResumeForwarder {
  onSuspend(): void;
  /** Posts the wake to every host; returns the message (null when there was nothing to tell). */
  onResume(): PowerResumedHostMessage | null;
}

export function createPowerResumeForwarder(deps: {
  listHosts(): Iterable<HostPort>;
  now?: () => number;
  onPostFailed?: (error: unknown) => void;
}): PowerResumeForwarder {
  const now = deps.now ?? Date.now;
  let suspendedAtMs: number | undefined;
  return {
    onSuspend() {
      suspendedAtMs = now();
    },
    onResume() {
      const message: PowerResumedHostMessage = {
        type: HostMessageTypes.PowerResumed,
        resumedAtMs: now(),
        ...(suspendedAtMs !== undefined ? { suspendedAtMs } : {}),
      };
      suspendedAtMs = undefined;
      let posted = 0;
      for (const host of deps.listHosts()) {
        try {
          host.postMessage(message);
          posted += 1;
        } catch (error) {
          // A host that is exiting cannot take the message; the others still do.
          deps.onPostFailed?.(error);
        }
      }
      return posted > 0 ? message : null;
    },
  };
}
