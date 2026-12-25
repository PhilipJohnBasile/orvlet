// ⌘Q hold-to-quit circular progress HUD while local models or active agents are running (Wave 11E #19).
import { memo, useEffect, useRef, useState } from "react";
import { PowerIcon } from "lucide-react";
import { isAppleKeyboardPlatform } from "@/lib/keyboardShortcuts.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import {
  listLiveSessionsIndexes,
  observeAllSessionsIndexes,
} from "@/v4/sessionsIndexRegistry.js";
import {
  QUIT_HOLD_DURATION_MS,
  computeQuitHoldProgress,
  formatQuitGuardReason,
  shouldGuardQuit,
} from "@/quit-hold/quitHoldModel.js";

function countRunningAgents(): number {
  let running = 0;
  for (const snapshot of listLiveSessionsIndexes()) {
    for (const session of snapshot.sessions) {
      if (session.phase === "running") running += 1;
    }
  }
  return running;
}

export interface QuitHoldOverlayProps {
  enabled?: boolean;
  onConfirmQuit?: () => void;
}

function QuitHoldOverlayImpl({ enabled = true, onConfirmQuit }: QuitHoldOverlayProps) {
  const services = useOptionalServices();
  const [holding, setHolding] = useState(false);
  const [progress, setProgress] = useState(0);
  const [reason, setReason] = useState("");
  const loadedModelRef = useRef<string | null>(null);
  const runningCountRef = useRef(0);
  const rafRef = useRef<number | null>(null);
  const startTimeRef = useRef<number | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const syncRunning = () => {
      runningCountRef.current = countRunningAgents();
    };
    syncRunning();
    return observeAllSessionsIndexes(syncRunning);
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    const providerSettings = services?.providerSettingsService;
    if (!providerSettings) {
      loadedModelRef.current = null;
      return;
    }
    let active = true;
    let inFlight = false;
    let timer: number | null = null;
    let delayMs = 15_000;

    const schedule = () => {
      if (!active) return;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        void poll();
      }, delayMs);
    };

    const poll = () => {
      if (!active || inFlight) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        schedule();
        return;
      }
      inFlight = true;
      void providerSettings
        .getOrvletEngineState()
        .then((state) => {
          if (!active) return;
          const model = state.process === "running" ? state.status?.model : null;
          loadedModelRef.current = model ? (model.name || model.id || null) : null;
          delayMs = 15_000;
        })
        .catch(() => {
          if (!active) return;
          delayMs = Math.min(delayMs * 2, 120_000);
        })
        .finally(() => {
          inFlight = false;
          schedule();
        });
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible" && active && !inFlight) {
        if (timer !== null) {
          window.clearTimeout(timer);
          timer = null;
        }
        poll();
      }
    };

    poll();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      active = false;
      if (timer !== null) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [enabled, services?.providerSettingsService]);

  useEffect(() => {
    if (!enabled) return;
    const apple = isAppleKeyboardPlatform();

    const cancelHold = () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      startTimeRef.current = null;
      setHolding(false);
      setProgress(0);
    };

    const tick = () => {
      if (startTimeRef.current === null) return;
      const next = computeQuitHoldProgress(performance.now() - startTimeRef.current, QUIT_HOLD_DURATION_MS);
      setProgress(next);
      if (next >= 1) {
        cancelHold();
        if (onConfirmQuit) {
          onConfirmQuit();
        } else {
          window.close();
        }
        return;
      }
      rafRef.current = window.requestAnimationFrame(tick);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      const mod = apple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (!mod || event.altKey || event.shiftKey || event.key.toLowerCase() !== "q") return;

      const ctx = {
        runningAgentCount: runningCountRef.current,
        loadedLocalModelName: loadedModelRef.current,
      };
      if (!shouldGuardQuit(ctx)) return;

      event.preventDefault();
      if (startTimeRef.current !== null) return;

      setReason(formatQuitGuardReason(ctx));
      setHolding(true);
      setProgress(0);
      startTimeRef.current = performance.now();
      rafRef.current = window.requestAnimationFrame(tick);
    };

    const handleKeyUp = (event: KeyboardEvent) => {
      if (startTimeRef.current === null) return;
      if (
        event.key.toLowerCase() === "q" ||
        event.key === "Meta" ||
        event.key === "Control"
      ) {
        cancelHold();
      }
    };

    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("keyup", handleKeyUp, true);
    window.addEventListener("blur", cancelHold);
    return () => {
      cancelHold();
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("keyup", handleKeyUp, true);
      window.removeEventListener("blur", cancelHold);
    };
  }, [enabled, onConfirmQuit]);

  if (!holding) return null;

  const shortcut = isAppleKeyboardPlatform() ? "⌘Q" : "Ctrl+Q";
  const radius = 22;
  const circumference = 2 * Math.PI * radius;
  const strokeDashoffset = circumference * (1 - progress);

  return (
    <div
      role="alertdialog"
      aria-live="assertive"
      aria-label={`Hold ${shortcut} to quit`}
      data-testid="quit-hold-overlay"
      className="pointer-events-none fixed inset-0 z-[120] flex items-center justify-center bg-background/45 backdrop-blur-xs"
    >
      <div className="flex flex-col items-center gap-3 rounded-2xl border border-border-hover bg-card/95 px-7 py-5 shadow-lg backdrop-blur-md">
        <div className="relative flex size-14 items-center justify-center">
          <svg className="-rotate-90 size-14" viewBox="0 0 56 56" aria-hidden="true">
            <circle
              cx="28"
              cy="28"
              r={radius}
              fill="none"
              strokeWidth="3"
              className="stroke-border"
            />
            <circle
              cx="28"
              cy="28"
              r={radius}
              fill="none"
              strokeWidth="3"
              strokeLinecap="round"
              strokeDasharray={circumference}
              strokeDashoffset={strokeDashoffset}
              className="stroke-brand transition-[stroke-dashoffset] duration-75"
            />
          </svg>
          <PowerIcon className="absolute size-5 text-foreground" aria-hidden="true" />
        </div>
        <div className="text-center">
          <p className="text-ui-base font-medium text-foreground">
            Hold <kbd className="rounded bg-surface px-1.5 py-0.5 font-mono text-ui-sm">{shortcut}</kbd> to quit
          </p>
          {reason ? (
            <p className="mt-0.5 text-ui-xs text-foreground-subtle">{reason}</p>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export const QuitHoldOverlay = memo(QuitHoldOverlayImpl);
