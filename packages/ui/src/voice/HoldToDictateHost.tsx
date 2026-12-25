/**
 * Hold-to-dictate (specs/voice-hold-to-dictate-row2674.md): holding the primary mouse button still
 * in any enabled text field starts the existing on-device dictation (`useDictation`); releasing it
 * stops, and the transcript is inserted at the caret. Mounted once at the root when the setting is
 * on. The gesture rules live in `lib/holdToDictate.ts`; the microphone stays in Main's helper.
 */
import { useEffect, useMemo, useRef } from "react";
import { MicIcon } from "lucide-react";
import { useDictation, type VoiceDictationPlatform } from "@/hooks/useDictation.js";
import { DictationProblemNotice } from "@/voice/DictationControls.js";
import { createHoldDictationTarget } from "@/lib/holdDictationTarget.js";
import { createHoldGesture, isHoldDictationTarget, type HoldGesture } from "@/lib/holdToDictate.js";
import { isDictationActive, isDictationProblem } from "@/lib/dictationState.js";

function editableTarget(node: EventTarget | null): HTMLElement | null {
  if (!(node instanceof HTMLElement)) return null;
  const candidate = node.closest<HTMLElement>("input, textarea, [contenteditable]");
  if (!candidate) return null;
  const optedOut = candidate.closest("[data-hold-dictate='off']") !== null;
  const input = candidate as HTMLInputElement;
  return isHoldDictationTarget({
    tagName: candidate.tagName,
    type: input.type,
    disabled: input.disabled,
    readOnly: input.readOnly,
    isContentEditable: candidate.isContentEditable,
    optedOut,
  })
    ? candidate
    : null;
}

export function HoldToDictateHost({
  platform,
  holdMs,
}: {
  platform: VoiceDictationPlatform | null | undefined;
  /** Hold threshold; tests shorten it. */
  holdMs?: number;
}) {
  const target = useMemo(() => createHoldDictationTarget(), []);
  const containerRef = useRef<HTMLElement | null>(null);
  const dictation = useDictation({ platform, target, containerRef });
  const api = useRef(dictation);
  api.current = dictation;
  const gestureRef = useRef<HoldGesture | null>(null);
  const available = dictation.available;

  useEffect(() => {
    if (!available) return;
    let pressed: HTMLElement | null = null;
    let suppressClick = false;
    const gesture = createHoldGesture(
      {
        onHold() {
          if (!pressed) return;
          suppressClick = true;
          target.aim(pressed);
          api.current.begin(true);
        },
        onRelease() {
          api.current.stop();
        },
        onAbort() {
          api.current.cancel();
        },
      },
      { set: (callback, ms) => window.setTimeout(callback, ms), clear: (handle) => window.clearTimeout(handle as number) },
      holdMs ? { holdMs } : {},
    );
    gestureRef.current = gesture;
    const onDown = (event: PointerEvent) => {
      suppressClick = false;
      pressed = editableTarget(event.target);
      const busy = isDictationActive(api.current.state.phase);
      gesture.press({
        button: event.button,
        x: event.clientX,
        y: event.clientY,
        eligible: pressed !== null && !busy,
        composing: (event as PointerEvent & { isComposing?: boolean }).isComposing === true,
        modified: event.ctrlKey || event.altKey || event.metaKey || event.shiftKey,
      });
    };
    const onMove = (event: PointerEvent) => gesture.move(event.clientX, event.clientY);
    const onUp = () => gesture.release();
    const onCancel = () => gesture.cancel();
    const onClick = (event: MouseEvent) => {
      if (!suppressClick) return;
      suppressClick = false;
      event.stopPropagation();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") gesture.cancel();
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("pointermove", onMove, true);
    document.addEventListener("pointerup", onUp, true);
    document.addEventListener("pointercancel", onCancel, true);
    document.addEventListener("click", onClick, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", onCancel);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("pointermove", onMove, true);
      document.removeEventListener("pointerup", onUp, true);
      document.removeEventListener("pointercancel", onCancel, true);
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", onCancel);
      gesture.cancel();
      gestureRef.current = null;
    };
  }, [available, holdMs, target]);

  if (!available) return null;
  const { phase } = dictation.state;
  if (isDictationProblem(phase)) {
    return (
      <div className="fixed bottom-6 left-1/2 z-50 w-80 -translate-x-1/2 rounded-lg border border-border bg-popover p-3 shadow-xs" data-testid="hold-dictate-problem">
        <DictationProblemNotice dictation={dictation} />
      </div>
    );
  }
  if (!isDictationActive(phase)) return null;
  const label =
    phase === "listening" ? "Listening… release to insert" : phase === "processing" ? "Transcribing…" : "Starting dictation…";
  return (
    <div
      className="pointer-events-none fixed bottom-6 left-1/2 z-50 flex -translate-x-1/2 items-center gap-2 rounded-full border border-border bg-popover px-3 py-1.5 text-ui-sm text-foreground shadow-xs"
      role="status"
      data-testid="hold-dictate-indicator"
      data-dictation-phase={phase}
    >
      <MicIcon className={phase === "listening" ? "size-4 animate-pulse text-foreground" : "size-4 text-foreground-subtle"} />
      {label}
    </div>
  );
}
