import type { PaneSplitSide } from "@/v4/paneLayoutTree.js";

export const WORKBENCH_SESSION_DRAG_MIME = "application/x-orvlet-session";

export interface WorkbenchSessionDragPayload {
  readonly kind: "orvlet/session";
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
  readonly remoteSessionId?: string;
  readonly sessionId: string;
}

/** Dragging a conversation pane itself (by its header grip) onto another pane swaps the two leaves. */
export const WORKBENCH_PANE_DRAG_MIME = "application/x-orvlet-pane";

export interface WorkbenchPaneDragPayload {
  readonly kind: "orvlet/pane";
  readonly paneId: string;
}

let activeWorkbenchSessionDragPayload: WorkbenchSessionDragPayload | null = null;
let activeWorkbenchPaneDragPayload: WorkbenchPaneDragPayload | null = null;

interface DataTransferLike {
  readonly types?: Iterable<string> | ArrayLike<string>;
  getData(type: string): string;
}

interface RectLike {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export function serializeWorkbenchSessionDragPayload(payload: WorkbenchSessionDragPayload): string {
  return JSON.stringify(payload);
}

export function setActiveWorkbenchSessionDragPayload(payload: WorkbenchSessionDragPayload): void {
  activeWorkbenchSessionDragPayload = payload;
}

export function clearActiveWorkbenchSessionDragPayload(): void {
  activeWorkbenchSessionDragPayload = null;
}

export function serializeWorkbenchPaneDragPayload(payload: WorkbenchPaneDragPayload): string {
  return JSON.stringify(payload);
}

export function setActiveWorkbenchPaneDragPayload(payload: WorkbenchPaneDragPayload): void {
  activeWorkbenchPaneDragPayload = payload;
}

export function clearActiveWorkbenchPaneDragPayload(): void {
  activeWorkbenchPaneDragPayload = null;
}

export function getActiveWorkbenchPaneDragPayload(): WorkbenchPaneDragPayload | null {
  return activeWorkbenchPaneDragPayload;
}

/** A pane drop is a swap only between two different panes; dropping on itself is a no-drop. */
export function canSwapPaneOnDrop(sourcePaneId: string, targetPaneId: string): boolean {
  return sourcePaneId.length > 0 && targetPaneId.length > 0 && sourcePaneId !== targetPaneId;
}

export function parseWorkbenchPaneDragPayload(
  dataTransfer: DataTransferLike,
): WorkbenchPaneDragPayload | null {
  if (!Array.from(dataTransfer.types ?? []).includes(WORKBENCH_PANE_DRAG_MIME)) {
    return null;
  }
  try {
    const raw = dataTransfer.getData(WORKBENCH_PANE_DRAG_MIME);
    if (!raw) {
      return activeWorkbenchPaneDragPayload;
    }
    const parsed = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.kind !== "orvlet/pane" || typeof parsed.paneId !== "string" || !parsed.paneId) {
      return null;
    }
    return { kind: "orvlet/pane", paneId: parsed.paneId };
  } catch {
    return null;
  }
}

function dataTransferHasType(dataTransfer: DataTransferLike): boolean {
  return Array.from(dataTransfer.types ?? []).includes(WORKBENCH_SESSION_DRAG_MIME);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseWorkbenchSessionDragPayload(
  dataTransfer: DataTransferLike,
): WorkbenchSessionDragPayload | null {
  if (!dataTransferHasType(dataTransfer)) {
    return null;
  }
  try {
    const raw = dataTransfer.getData(WORKBENCH_SESSION_DRAG_MIME);
    if (!raw) {
      return activeWorkbenchSessionDragPayload;
    }
    const parsed = JSON.parse(raw);
    if (
      !isRecord(parsed) ||
      parsed.kind !== "orvlet/session" ||
      typeof parsed.workspacePath !== "string" ||
      typeof parsed.sessionId !== "string"
    ) {
      return null;
    }
    return {
      kind: "orvlet/session",
      workspacePath: parsed.workspacePath,
      workspaceIdentity:
        typeof parsed.workspaceIdentity === "string" ? parsed.workspaceIdentity : undefined,
      remoteSessionId:
        typeof parsed.remoteSessionId === "string" ? parsed.remoteSessionId : undefined,
      sessionId: parsed.sessionId,
    };
  } catch {
    return null;
  }
}

export function resolveWorkbenchDropSide(
  rect: RectLike,
  clientX: number,
  clientY: number,
): PaneSplitSide | null {
  if (rect.width <= 0 || rect.height <= 0) {
    return null;
  }

  const x = (clientX - rect.left) / rect.width;
  const y = (clientY - rect.top) / rect.height;
  if (x < 0 || x > 1 || y < 0 || y > 1) {
    return null;
  }

  const distances: Array<readonly [PaneSplitSide, number]> = [
    ["left", x],
    ["right", 1 - x],
    ["up", y],
    ["down", 1 - y],
  ];
  const [side, distance] = distances.reduce((best, candidate) =>
    candidate[1] < best[1] ? candidate : best,
  );

  return distance <= 0.32 ? side : null;
}
