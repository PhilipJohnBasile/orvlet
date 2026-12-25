// Automatic session reconnect (specs/session-auto-reconnect.md, ledger row 2555). After the
// conversation subscription fails with a connection error the pane retries for up to a minute on a
// fixed, bounded backoff and then says plainly that it stopped. Queued prompts stay in the runtime's
// persisted queue, so a reconnect that succeeds drains them normally; this module only decides when
// to try again and what to tell the user. Pure: the caller supplies the clock and the retry call.
import { classifyRestoreError } from "@orvlet/shared";

/** How long the pane keeps trying before it stops and asks the user. */
export const AUTO_RECONNECT_WINDOW_MS = 60_000;

/** One delay per retry, in milliseconds. The last entry repeats while the window lasts. */
export const AUTO_RECONNECT_DELAYS_MS = [1_000, 1_000, 2_000, 3_000, 5_000, 8_000, 10_000, 15_000] as const;

export type AutoReconnectPhase = "idle" | "waiting" | "exhausted";

export interface AutoReconnectState {
  phase: AutoReconnectPhase;
  /** Retries already made inside the current window (0 before the first). */
  attempt: number;
  /** Milliseconds left in the window; 0 once exhausted. */
  remainingMs: number;
}

/**
 * Whether the pane is inside one subscription-down episode: the subscription is in its error
 * state, or a retry started from that error is still connecting. The store keeps `lastError`
 * through the connecting phase and clears it only when a subscribe succeeds, so a connecting
 * status with a last error belongs to the same episode (and the same one-minute window), while
 * the first connecting phase of a session has no last error and is not an episode.
 */
export function isSubscriptionDown(
  status: "connecting" | "live" | "error" | "closed",
  lastError: string | null | undefined,
): boolean {
  return status === "error" || (status === "connecting" && Boolean(lastError));
}

/** A connection failure the pane may retry; a confirmed missing task is never retried automatically. */
export function isAutoReconnectError(error: string | null | undefined): boolean {
  if (!error) return true;
  return classifyRestoreError(error).status !== "absent";
}

/**
 * The next retry for a failed subscription: the delay before it (null when the window has no time
 * left), and the time that remains after that delay. `attempt` counts retries already made.
 */
export function nextAutoReconnect(
  attempt: number,
  elapsedMs: number,
  budgetMs: number = AUTO_RECONNECT_WINDOW_MS,
): { delayMs: number; remainingMs: number } | null {
  const remaining = Math.max(0, budgetMs - Math.max(0, elapsedMs));
  if (remaining <= 0) return null;
  const index = Math.min(Math.max(0, Math.trunc(attempt)), AUTO_RECONNECT_DELAYS_MS.length - 1);
  return {
    delayMs: Math.min(AUTO_RECONNECT_DELAYS_MS[index] ?? 1_000, remaining),
    remainingMs: remaining,
  };
}

export function autoReconnectMessage(state: AutoReconnectState): string | null {
  if (state.phase === "waiting") {
    const seconds = Math.max(1, Math.ceil(state.remainingMs / 1_000));
    return `Reconnecting automatically (${seconds} s left). Queued messages are kept and are sent when the connection returns.`;
  }
  if (state.phase === "exhausted") {
    return "Could not reconnect within a minute. Queued messages are kept; Reconnect tries again.";
  }
  return null;
}
