import { useCallback, useEffect, useRef, useState } from "react";

const MODEL_PROVIDER_TEXT_IDLE_TRIGGER_MS = 1_200;

/**
 * Provider text is preserved and Model Config Resolution shares the "stop after execution" semantics.
 * New input only replaces the unfired timer; blur/Enter/save flush immediately performs the same action.
 */
export function useIdleTrigger<TResult>(
  action: () => TResult | Promise<TResult>,
  delayMs = MODEL_PROVIDER_TEXT_IDLE_TRIGGER_MS,
) {
  const actionRef = useRef(action);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [scheduled, setScheduled] = useState(false);
  actionRef.current = action;

  const cancel = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = null;
    setScheduled(false);
  }, []);

  const flush = useCallback(async (): Promise<TResult> => {
    cancel();
    return actionRef.current();
  }, [cancel]);

  const schedule = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    setScheduled(true);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setScheduled(false);
      // Failure of an idle action is displayed by the owning form at the next blur/save; the timer itself cannot produce
      // unhandled rejections; otherwise, a failed parse will contaminate the whole Renderer Drop link.
      try {
        void Promise.resolve(actionRef.current()).catch(() => undefined);
      } catch {
        // Synchronous failures are also left to the owning form and appear at explicit form flush time.
      }
    }, delayMs);
  }, [delayMs]);

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = null;
    },
    [],
  );

  return { cancel, flush, schedule, scheduled } as const;
}
