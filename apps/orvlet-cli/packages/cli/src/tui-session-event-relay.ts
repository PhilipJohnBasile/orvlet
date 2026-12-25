// The TUI follows persistent session events.
//
// It is a module, so that app remounting at that time can be unit-tested directly; if it were hidden inside tui-prompt-handler
// it could only be tested through the whole app factory, and the consequences of a leak are silent — once the session changes, the TUI
// If it stops receiving events (dwf progress, notification drive cycle), the interface looks completely normal.
import type { SessionEvent } from "@orvlet/contracts";

/** Read the subscription function from runtime; return undefined if it cannot be read (the capability is not a static type). */
type SessionEventSubscriberReader = (
  runtime: unknown,
) => ((sink: { onSessionEvent: (event: SessionEvent) => void }) => () => void) | undefined;

interface TuiSessionEventRelay {
  /** Register one sink; returning the first sink triggers a real attachment. */
  addSink: (sink: (event: SessionEvent) => void) => () => void;
  /** The app changed: first the old one, then the current one, and at that point the current runtime has no sink attached. */
  reattach: () => void;
  /** Remove the currently subscribed (non-null) sink registration. */
  detach: () => void;
  /** The currently attached sinks (for testing and diagnostics). */
  isAttached: () => boolean;
}

export function createTuiSessionEventRelay(input: {
  /** Read the current app's runtime each time — read-only, not passed along, so it follows replaceApp. */
  currentRuntime: () => unknown;
  readSubscriber: SessionEventSubscriberReader;
}): TuiSessionEventRelay {
  const sinks = new Set<(event: SessionEvent) => void>();
  let detachCurrent: (() => void) | undefined;

  const detach = (): void => {
    detachCurrent?.();
    detachCurrent = undefined;
  };

  const reattach = (): void => {
    detach();
    if (sinks.size === 0) return;
    const subscribe = input.readSubscriber(input.currentRuntime());
    detachCurrent = subscribe?.({
      onSessionEvent: (event) => {
        // Passing the Set directly: JS Set iteration for "smoke in history" is safe (unvisited items are overthrown during smoke),
        // Therefore, consuming this item in the sink during the round will not damage this output, nor should this item be received again.
        for (const sink of sinks) sink(event);
      },
    });
  };

  return {
    addSink: (sink) => {
      sinks.add(sink);
      if (sinks.size === 1) reattach();
      return () => {
        sinks.delete(sink);
        if (sinks.size === 0) detach();
      };
    },
    reattach,
    detach,
    isAttached: () => detachCurrent !== undefined,
  };
}
