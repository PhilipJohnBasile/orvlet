import { useEffect, useRef, useState } from "react";
import { PauseIcon, PlayIcon, RotateCcwIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion.js";
import {
  answerSeededRandom,
  formatToolDuration,
  toolTimerElapsed,
  toolTimerView,
  type ToolComponent,
  type ToolTimerState,
} from "./interactiveAnswerToolModel.js";

// Native answer timers and the celebration burst (specs/answer-tools.md, "Timers" and
// "Celebration"). Time comes from timestamps kept in the answer interaction owner, so a timer keeps
// its value through remounts; the display refreshes only while it runs and is mounted.

const TICK_MS = 250;

export function ToolTimer({
  timer,
  state,
  onChange,
  onDone,
}: {
  timer: ToolComponent;
  state: ToolTimerState | undefined;
  onChange: (next: ToolTimerState) => void;
  onDone: () => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  const [announcement, setAnnouncement] = useState("");
  const running = state?.running === true;
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const handle = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(handle);
  }, [running]);
  const elapsed = toolTimerElapsed(state, running ? Math.max(now, state?.startedAt ?? now) : now);
  const view = toolTimerView(timer, elapsed);
  // Phase changes and the finish are announced; ticks never are.
  const phaseKey = view.done ? "done" : view.phase ? `${view.phase}:${view.round}` : "";
  const lastPhase = useRef(phaseKey);
  useEffect(() => {
    if (lastPhase.current === phaseKey) return;
    lastPhase.current = phaseKey;
    if (view.done) setAnnouncement(`${timer.label}: done.`);
    else if (view.phase && running) setAnnouncement(`${timer.label}: round ${view.round} of ${view.rounds}, ${view.phase.toLowerCase()}.`);
  }, [phaseKey, running, timer.label, view.done, view.phase, view.round, view.rounds]);
  // A finished countdown or interval stops, and its onDone actions run once for this finish.
  useEffect(() => {
    if (!view.done || !state || state.doneHandled) return;
    onChange({ running: false, startedAt: null, elapsedMs: view.elapsedMs, doneHandled: true });
    onDone();
  }, [onChange, onDone, state, view.done, view.elapsedMs]);
  const start = () => {
    const at = Date.now();
    setNow(at);
    onChange({ running: true, startedAt: at, elapsedMs: state?.elapsedMs ?? 0, doneHandled: false });
    setAnnouncement(`${timer.label}: started.`);
  };
  const pause = () => {
    const at = Date.now();
    onChange({ running: false, startedAt: null, elapsedMs: toolTimerElapsed(state, at), doneHandled: state?.doneHandled ?? false });
    setAnnouncement(`${timer.label}: paused.`);
  };
  const reset = () => {
    onChange({ running: false, startedAt: null, elapsedMs: 0, doneHandled: false });
    setAnnouncement(`${timer.label}: reset.`);
  };
  const shown = timer.mode === "stopwatch" ? view.elapsedMs : view.remainingMs;
  return (
    <div className="flex min-w-0 flex-col gap-2 rounded-lg bg-surface p-3" data-answer-timer={timer.mode}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-ui-caption text-foreground-subtle">{timer.label}</span>
        {view.phase ? (
          <span className="text-ui-xs text-foreground-subtle" data-answer-timer-phase="">
            Round {view.round} of {view.rounds} · {view.phase}
          </span>
        ) : null}
      </div>
      <div
        role="timer"
        aria-live="off"
        aria-label={`${timer.label} time`}
        className={cn("text-ui-xl font-medium tabular-nums", view.done && "text-success")}
        data-answer-timer-value=""
      >
        {view.done ? "Done" : formatToolDuration(shown)}
      </div>
      <div className="flex flex-wrap gap-2">
        {running ? (
          <Button type="button" variant="outline" size="xs" onClick={pause}>
            <PauseIcon />
            Pause
          </Button>
        ) : (
          <Button type="button" variant="outline" size="xs" onClick={start} disabled={view.done}>
            <PlayIcon />
            {elapsed > 0 && !view.done ? "Resume" : "Start"}
          </Button>
        )}
        <Button type="button" variant="ghost" size="xs" onClick={reset}>
          <RotateCcwIcon />
          Reset
        </Button>
      </div>
      <span className="sr-only" role="status" aria-live="polite">
        {announcement}
      </span>
    </div>
  );
}

const CONFETTI_PIECES = 24;
const CONFETTI_COLORS = ["bg-primary", "bg-success", "bg-warning", "bg-brand", "bg-icon-blue"];

export function ToolCelebration({ active, message, seed }: { active: boolean; message: string; seed: number }) {
  const reduced = usePrefersReducedMotion();
  const layer = useRef<HTMLDivElement>(null);
  const previous = useRef(active);
  const [bursts, setBursts] = useState(0);
  useEffect(() => {
    if (active && !previous.current) setBursts((count) => count + 1);
    previous.current = active;
  }, [active]);
  useEffect(() => {
    if (!bursts || reduced || !layer.current) return;
    const pieces = [...layer.current.children] as HTMLElement[];
    const animations = pieces.map((piece, index) => {
      const dx = (answerSeededRandom(seed + index * 31 + bursts) - 0.5) * 200;
      const dy = -8 - answerSeededRandom(seed + index * 17 + bursts) * 16;
      const turn = (answerSeededRandom(seed + index * 7) - 0.5) * 720;
      return piece.animate?.(
        [
          { transform: "translate(0, 0) rotate(0deg)", opacity: 1 },
          { transform: `translate(${dx}px, ${dy}px) rotate(${turn / 2}deg)`, opacity: 1, offset: 0.5 },
          { transform: `translate(${dx * 1.2}px, ${dy + 40}px) rotate(${turn}deg)`, opacity: 0 },
        ],
        { duration: 1_200, easing: "cubic-bezier(0.2, 0.7, 0.4, 1)", fill: "none" },
      );
    });
    return () => animations.forEach((animation) => animation?.cancel());
  }, [bursts, reduced, seed]);
  if (!active) return null;
  return (
    <div className="relative flex min-w-0 items-center gap-2 overflow-hidden rounded-lg bg-surface p-3" data-answer-celebrate={reduced ? "static" : "motion"}>
      <span className="rounded-md bg-success px-2 py-0.5 text-ui-xs font-medium text-success-foreground" aria-hidden="true">
        ✓
      </span>
      <span className="text-ui-base font-medium" role="status" aria-live="polite">
        {message}
      </span>
      {!reduced && bursts > 0 ? (
        <div ref={layer} key={bursts} aria-hidden="true" className="pointer-events-none absolute left-1/2 top-1/2 size-0" data-answer-confetti="">
          {Array.from({ length: CONFETTI_PIECES }, (_, index) => (
            <span key={index} className={cn("absolute size-1.5 rounded-sm opacity-0", CONFETTI_COLORS[index % CONFETTI_COLORS.length])} />
          ))}
        </div>
      ) : null}
    </div>
  );
}
