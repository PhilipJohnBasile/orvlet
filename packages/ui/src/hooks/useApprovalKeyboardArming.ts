import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  createApprovalKeyboardArming,
  isApprovalAnswerKey,
  type ApprovalKeyboardArming,
} from "@/lib/approvalKeyboardArming.js";

/** Value of `data-approval-keys` on a guarded surface. */
export type ApprovalKeysState = "armed" | "paused";

/**
 * Guards an approval surface's keyboard answers (specs/tool-approvals.md, "Keyboard arming after
 * focus changes"). Answer keys (Enter, Space, plain digits) are stopped before any of the surface's
 * own handlers run while it is disarmed: for the arming delay after it mounts or `resetKey`
 * changes, after focus enters it from outside, and after the window gains focus or becomes visible.
 * Auto-repeats never answer. A pointer press inside the surface arms it at once; clicks are never
 * delayed. `isArmed` is the authoritative check for answers that do not come from a key event on
 * the surface (⇧⌘Y, keypad commands).
 */
export function useApprovalKeyboardArming(
  surfaceRef: RefObject<HTMLElement | null>,
  resetKey?: unknown,
): {
  armed: boolean;
  keysState: ApprovalKeysState;
  isArmed: () => boolean;
  /** For answers without a key event on the surface (⇧⌘Y, keypad): see `admitCommand`. */
  admitCommand: () => boolean;
} {
  const armingRef = useRef<ApprovalKeyboardArming | null>(null);
  if (!armingRef.current) armingRef.current = createApprovalKeyboardArming();
  const [armed, setArmed] = useState(false);

  useEffect(() => {
    const arming = armingRef.current;
    const element = surfaceRef.current;
    if (!arming || !element) return;
    const ownerWindow = element.ownerDocument.defaultView;
    if (!ownerWindow) return;
    let timer: number | undefined;
    let pointerActive = false;

    const sync = () => {
      if (timer !== undefined) ownerWindow.clearTimeout(timer);
      timer = undefined;
      if (arming.isArmed()) {
        setArmed(true);
        return;
      }
      setArmed(false);
      timer = ownerWindow.setTimeout(sync, Math.max(1, arming.msUntilArmed()));
    };
    const disarm = () => {
      arming.disarm();
      sync();
    };

    const onPointerDown = () => {
      pointerActive = true;
      arming.armByPointer();
      sync();
    };
    const onPointerEnd = () => {
      pointerActive = false;
    };
    const onFocusIn = (event: FocusEvent) => {
      // Focus moved by the user's own press inside the surface is not a surprise.
      if (pointerActive) return;
      const from = event.relatedTarget as Node | null;
      if (from && typeof from.nodeType === "number" && element.contains(from)) return;
      disarm();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (!isApprovalAnswerKey(event, event.target)) return;
      if (arming.admitKeyDown(event)) return;
      // Stop it before the target's own handler (and a button's Enter/Space activation).
      event.preventDefault();
      event.stopPropagation();
    };
    const onKeyUp = (event: KeyboardEvent) => {
      // A refused Space must not activate the focused button on release either.
      if (arming.releaseKey(event)) event.preventDefault();
    };
    const onWindowFocus = () => disarm();
    const onWindowBlur = () => {
      // Keys released while Orvlet is in the background never send a key-up here.
      pointerActive = false;
      arming.forgetHeldKeys();
    };
    const onVisibilityChange = () => {
      if (element.ownerDocument.visibilityState === "visible") disarm();
    };

    disarm();
    element.addEventListener("pointerdown", onPointerDown, true);
    element.addEventListener("mousedown", onPointerDown, true);
    element.addEventListener("focusin", onFocusIn, true);
    element.addEventListener("keydown", onKeyDown, true);
    ownerWindow.addEventListener("pointerup", onPointerEnd, true);
    ownerWindow.addEventListener("pointercancel", onPointerEnd, true);
    ownerWindow.addEventListener("mouseup", onPointerEnd, true);
    ownerWindow.addEventListener("keyup", onKeyUp, true);
    ownerWindow.addEventListener("focus", onWindowFocus);
    ownerWindow.addEventListener("blur", onWindowBlur);
    element.ownerDocument.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      if (timer !== undefined) ownerWindow.clearTimeout(timer);
      element.removeEventListener("pointerdown", onPointerDown, true);
      element.removeEventListener("mousedown", onPointerDown, true);
      element.removeEventListener("focusin", onFocusIn, true);
      element.removeEventListener("keydown", onKeyDown, true);
      ownerWindow.removeEventListener("pointerup", onPointerEnd, true);
      ownerWindow.removeEventListener("pointercancel", onPointerEnd, true);
      ownerWindow.removeEventListener("mouseup", onPointerEnd, true);
      ownerWindow.removeEventListener("keyup", onKeyUp, true);
      ownerWindow.removeEventListener("focus", onWindowFocus);
      ownerWindow.removeEventListener("blur", onWindowBlur);
      element.ownerDocument.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [resetKey, surfaceRef]);

  const isArmed = useCallback(() => armingRef.current?.isArmed() === true, []);
  const admitCommand = useCallback(() => armingRef.current?.admitCommand() === true, []);
  return { armed, keysState: armed ? "armed" : "paused", isArmed, admitCommand };
}
