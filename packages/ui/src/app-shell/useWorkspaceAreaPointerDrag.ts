import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { resolveWorkspaceAreaDropSide, type WorkspaceArea, type WorkspaceAreaDragPayload } from "./workspaceMainPanelPlacement.js";
import type { SidePaneDock } from "@/lib/sidePaneRegionLayoutStore.js";

interface Gesture {
  payload: WorkspaceAreaDragPayload;
  element: HTMLButtonElement;
  pointerId: number;
  startX: number;
  startY: number;
  active: boolean;
  cleanup: () => void;
}

/** Owns transient pointer transactions only. Accepted placement stays with App's existing owner. */
export function useWorkspaceAreaPointerDrag({ workspaceKey, disabled, onMove }: {
  workspaceKey: string;
  disabled: boolean;
  onMove: (area: WorkspaceArea, side: SidePaneDock) => void;
}) {
  const targetRef = useRef<HTMLDivElement>(null);
  const gestureRef = useRef<Gesture | null>(null);
  const current = useRef({ workspaceKey, disabled, onMove });
  current.current = { workspaceKey, disabled, onMove };
  const [projection, setProjection] = useState<{ payload: WorkspaceAreaDragPayload; preview: SidePaneDock | null } | null>(null);

  const finish = useCallback((gesture: Gesture, point?: { x: number; y: number }, publish = true) => {
    if (gestureRef.current !== gesture) return;
    gestureRef.current = null;
    gesture.cleanup();
    try {
      if (gesture.element.hasPointerCapture?.(gesture.pointerId)) gesture.element.releasePointerCapture(gesture.pointerId);
    } catch { /* A removed capture surface has already cancelled the browser capture. */ }
    if (publish) setProjection(null);
    const latest = current.current;
    const target = targetRef.current;
    if (!point || !gesture.active || !gesture.element.isConnected || !target?.isConnected ||
        latest.disabled || latest.workspaceKey !== gesture.payload.workspaceKey) return;
    const side = resolveWorkspaceAreaDropSide(target.getBoundingClientRect(), point.x, point.y);
    if (side) latest.onMove(gesture.payload.area, side);
  }, []);
  const cancel = useCallback(() => {
    if (gestureRef.current) finish(gestureRef.current);
  }, [finish]);
  useEffect(() => { cancel(); }, [workspaceKey, disabled, cancel]);
  useEffect(() => () => {
    if (gestureRef.current) finish(gestureRef.current, undefined, false);
  }, [finish]);

  const start = useCallback((area: WorkspaceArea, event: ReactPointerEvent<HTMLButtonElement>) => {
    const latest = current.current;
    if (latest.disabled || !latest.workspaceKey.trim() || event.button !== 0 || event.isPrimary === false) return;
    cancel();
    event.preventDefault();
    event.stopPropagation();
    const element = event.currentTarget;
    element.focus({ preventScroll: true });
    const ownerDocument = element.ownerDocument;
    const ownerWindow = ownerDocument.defaultView;
    const gesture: Gesture = {
      payload: { workspaceKey: latest.workspaceKey, area }, element, pointerId: event.pointerId,
      startX: event.clientX, startY: event.clientY, active: false, cleanup: () => undefined,
    };
    gestureRef.current = gesture;
    const valid = (pointer: PointerEvent) => gestureRef.current === gesture && pointer.pointerId === gesture.pointerId;
    const move = (pointer: PointerEvent) => {
      if (!valid(pointer)) return;
      if (!element.isConnected || current.current.disabled || current.current.workspaceKey !== gesture.payload.workspaceKey) {
        finish(gesture);
        return;
      }
      if (!gesture.active && Math.hypot(pointer.clientX - gesture.startX, pointer.clientY - gesture.startY) < 8) return;
      gesture.active = true;
      pointer.preventDefault();
      pointer.stopPropagation();
      const target = targetRef.current;
      const preview = target?.isConnected ? resolveWorkspaceAreaDropSide(target.getBoundingClientRect(), pointer.clientX, pointer.clientY) : null;
      setProjection((previous) => previous?.payload === gesture.payload && previous.preview === preview ? previous : { payload: gesture.payload, preview });
    };
    const up = (pointer: PointerEvent) => {
      if (!valid(pointer)) return;
      if (gesture.active) { pointer.preventDefault(); pointer.stopPropagation(); }
      finish(gesture, { x: pointer.clientX, y: pointer.clientY });
    };
    const cancelPointer = (pointer: PointerEvent) => { if (valid(pointer)) finish(gesture); };
    const cancelGesture = () => finish(gesture);
    const cancelKey = (key: KeyboardEvent) => {
      if (key.key === "Escape") { key.preventDefault(); key.stopPropagation(); finish(gesture); }
    };
    gesture.cleanup = () => {
      ownerDocument.removeEventListener("pointermove", move, true);
      ownerDocument.removeEventListener("pointerup", up, true);
      ownerDocument.removeEventListener("pointercancel", cancelPointer, true);
      ownerDocument.removeEventListener("keydown", cancelKey, true);
      element.removeEventListener("lostpointercapture", cancelPointer);
      ownerWindow?.removeEventListener("blur", cancelGesture);
    };
    ownerDocument.addEventListener("pointermove", move, { capture: true, passive: false });
    ownerDocument.addEventListener("pointerup", up, true);
    ownerDocument.addEventListener("pointercancel", cancelPointer, true);
    ownerDocument.addEventListener("keydown", cancelKey, true);
    element.addEventListener("lostpointercapture", cancelPointer);
    ownerWindow?.addEventListener("blur", cancelGesture);
    try { element.setPointerCapture?.(gesture.pointerId); } catch { finish(gesture); }
    // The originating grip can unmount without ending a subsequent grip's newer gesture.
    return cancelGesture;
  }, [cancel, finish]);
  return { targetRef, activeDrag: projection?.payload ?? null, preview: projection?.preview ?? null, start, cancel };
}
