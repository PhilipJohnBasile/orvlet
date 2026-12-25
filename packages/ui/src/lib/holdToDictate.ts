/**
 * Hold-to-dictate gesture (specs/voice-hold-to-dictate-row2674.md). Pure logic: the caller feeds
 * pointer events and a timer; this decides when a press has become a hold, and when it is only a
 * click, a drag-select or an unwanted target. It never touches the DOM, the microphone or a clock.
 */

/** How long the primary button must stay down, without moving, before dictation starts. */
export const HOLD_TO_DICTATE_MS = 600;
/** How far (px) the pointer may drift during the hold before the press counts as a drag. */
export const HOLD_TO_DICTATE_MOVE_TOLERANCE_PX = 4;

export type HoldGesturePhase = "idle" | "pending" | "held";

export interface HoldGestureTimers {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface HoldGestureHandlers {
  /** The press became a hold: start dictation. */
  onHold(): void;
  /** The held button was released: stop dictation and transcribe. */
  onRelease(): void;
  /** The held press ended abnormally (pointer cancelled, window blurred): discard dictation. */
  onAbort(): void;
}

export interface HoldPress {
  /** `PointerEvent.button`; only 0 (primary) can hold. */
  button: number;
  x: number;
  y: number;
  /** The target is an enabled, writable, non-password text field (see `isHoldDictationTarget`). */
  eligible: boolean;
  /** An input method is composing text (IME); the hold must not interfere. */
  composing: boolean;
  /** Another modifier chord (ctrl/alt/meta/shift) is down: that is a different gesture. */
  modified: boolean;
}

export interface HoldGesture {
  readonly phase: HoldGesturePhase;
  press(press: HoldPress): void;
  move(x: number, y: number): void;
  release(): void;
  /** Ends a pending or held press without a release (blur, pointercancel, a second button). */
  cancel(): void;
}

export function createHoldGesture(
  handlers: HoldGestureHandlers,
  timers: HoldGestureTimers,
  options: { holdMs?: number; tolerancePx?: number } = {},
): HoldGesture {
  const holdMs = options.holdMs ?? HOLD_TO_DICTATE_MS;
  const tolerance = options.tolerancePx ?? HOLD_TO_DICTATE_MOVE_TOLERANCE_PX;
  let phase: HoldGesturePhase = "idle";
  let handle: unknown = null;
  let originX = 0;
  let originY = 0;
  const clearTimer = () => {
    if (handle !== null) timers.clear(handle);
    handle = null;
  };
  return {
    get phase() {
      return phase;
    },
    press(press) {
      clearTimer();
      if (phase === "held") handlers.onAbort();
      phase = "idle";
      if (press.button !== 0 || !press.eligible || press.composing || press.modified) return;
      phase = "pending";
      originX = press.x;
      originY = press.y;
      handle = timers.set(() => {
        handle = null;
        if (phase !== "pending") return;
        phase = "held";
        handlers.onHold();
      }, holdMs);
    },
    move(x, y) {
      if (phase !== "pending") return;
      if (Math.hypot(x - originX, y - originY) > tolerance) {
        clearTimer();
        phase = "idle";
      }
    },
    release() {
      clearTimer();
      const wasHeld = phase === "held";
      phase = "idle";
      if (wasHeld) handlers.onRelease();
    },
    cancel() {
      clearTimer();
      const wasHeld = phase === "held";
      phase = "idle";
      if (wasHeld) handlers.onAbort();
    },
  };
}

const TEXT_INPUT_TYPES = new Set(["text", "search", "url", "email", "tel", ""]);

/** Minimal element shape so the rule is testable without a DOM. */
export interface HoldTargetElement {
  tagName: string;
  type?: string;
  disabled?: boolean;
  readOnly?: boolean;
  isContentEditable?: boolean;
  /** `data-hold-dictate="off"` on the element or an ancestor opts a field out. */
  optedOut?: boolean;
}

/** Whether a press on this element may start hold-to-dictate: an enabled, writable, non-password text field. */
export function isHoldDictationTarget(element: HoldTargetElement | null | undefined): boolean {
  if (!element || element.optedOut) return false;
  if (element.disabled || element.readOnly) return false;
  const tag = element.tagName.toLowerCase();
  if (tag === "textarea") return true;
  if (tag === "input") return TEXT_INPUT_TYPES.has((element.type ?? "").toLowerCase());
  return element.isContentEditable === true;
}
