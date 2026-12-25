// React binding for the automatic session reconnect (specs/session-auto-reconnect.md, row 2555).
// The retry run belongs to the page: active stays true while the conversation subscription is in
// its error state, so a failed retry keeps the next one queued; a successful retry flips active and
// the effect clears its timers.
import { useEffect, useRef, useState } from "react";
import {
  AUTO_RECONNECT_WINDOW_MS,
  isAutoReconnectError,
  nextAutoReconnect,
  type AutoReconnectState,
} from "@/v4/autoReconnect.js";

const IDLE: AutoReconnectState = { phase: "idle", attempt: 0, remainingMs: 0 };

export function useAutoReconnect(input: {
  /** The conversation subscription is in its error state. */
  active: boolean;
  error: string | null | undefined;
  /** Re-subscribes the session (`lease.store.retry`). */
  retry: () => void;
  budgetMs?: number;
  /** Bumped by the manual Reconnect button: a fresh one-minute window starts. */
  windowKey?: number;
}): AutoReconnectState {
  const { active, error, retry, budgetMs = AUTO_RECONNECT_WINDOW_MS, windowKey = 0 } = input;
  const [state, setState] = useState<AutoReconnectState>(IDLE);
  const retryRef = useRef(retry);
  retryRef.current = retry;
  const errorRef = useRef(error);
  errorRef.current = error;

  useEffect(() => {
    if (!active || !isAutoReconnectError(errorRef.current)) {
      setState(IDLE);
      return;
    }
    const startedAt = Date.now();
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let ticker: ReturnType<typeof setInterval> | null = null;
    let cancelled = false;
    const remaining = () => Math.max(0, budgetMs - (Date.now() - startedAt));
    const publish = (phase: AutoReconnectState["phase"]) => {
      if (!cancelled) setState({ phase, attempt, remainingMs: remaining() });
    };
    const schedule = () => {
      if (cancelled) return;
      const next = nextAutoReconnect(attempt, Date.now() - startedAt, budgetMs);
      if (!next) {
        publish("exhausted");
        return;
      }
      publish("waiting");
      timer = setTimeout(() => {
        if (cancelled) return;
        attempt += 1;
        retryRef.current();
        schedule();
      }, next.delayMs);
    };
    ticker = setInterval(() => {
      if (!cancelled) setState((current) => (current.phase === "waiting" ? { ...current, remainingMs: remaining() } : current));
    }, 1_000);
    schedule();
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
      if (ticker !== null) clearInterval(ticker);
    };
  }, [active, budgetMs, windowKey]);

  return state;
}
