import type { SidePaneDock } from "@/lib/sidePaneRegionLayoutStore.js";

export type WorkspaceArea = "code" | "chat";

/** App owns this presentation state; tab and task ownership remain with their existing owners. */
export interface CodePresentation {
  readonly workspaceKey: string;
  readonly ownerTaskId: string | null;
  readonly activeTaskId: string | null;
  readonly chatVisible: boolean;
  readonly dock: SidePaneDock;
}

export function createCodePresentation(
  workspaceKey: string,
  ownerTaskId: string | null,
  activeTaskId: string | null,
): CodePresentation {
  return { workspaceKey, ownerTaskId, activeTaskId, chatVisible: false, dock: "left" };
}

export function resolveCodePresentation(
  state: CodePresentation | null,
  scope: { workspaceKey: string; workspaceMainView: string },
): CodePresentation | null {
  return scope.workspaceMainView === "chat" && state?.workspaceKey === scope.workspaceKey
    ? state
    : null;
}

export function revealCodePresentationChat(
  state: CodePresentation | null,
  workspaceKey: string,
): CodePresentation | null {
  if (!state || state.workspaceKey !== workspaceKey) return null;
  return state.chatVisible ? state : { ...state, chatVisible: true };
}

/** Persisting the captured draft updates its role without following a different selected chat. */
export function promoteCodePresentation(
  state: CodePresentation | null,
  workspaceKey: string,
  activeTaskId: string | null,
): CodePresentation | null {
  return state?.workspaceKey === workspaceKey &&
    activeTaskId !== null &&
    state.ownerTaskId === activeTaskId &&
    state.activeTaskId === null
    ? { ...state, activeTaskId }
    : state;
}

export function placeCodePresentationArea(
  state: CodePresentation | null,
  workspaceKey: string,
  area: WorkspaceArea,
  side: SidePaneDock,
): CodePresentation | null {
  if (!state || state.workspaceKey !== workspaceKey) return null;
  const dock = area === "code" ? side : side === "left" ? "right" : "left";
  return state.chatVisible && state.dock === dock ? state : { ...state, chatVisible: true, dock };
}

export const WORKSPACE_AREA_DRAG_MIME = "application/x-orvlet-workspace-area";

export interface WorkspaceAreaDragPayload {
  readonly workspaceKey: string;
  readonly area: WorkspaceArea;
}

/** Hit-test the current in-app work area; coordinates outside it never commit a placement. */
export function resolveWorkspaceAreaDropSide(
  bounds: Pick<DOMRect, "left" | "top" | "width" | "height">,
  x: number,
  y: number,
): SidePaneDock | null {
  if (![bounds.left, bounds.top, bounds.width, bounds.height, x, y].every(Number.isFinite) ||
      bounds.width <= 0 || bounds.height <= 0 || x < bounds.left || y < bounds.top ||
      x > bounds.left + bounds.width || y > bounds.top + bounds.height) return null;
  return x < bounds.left + bounds.width / 2 ? "left" : "right";
}

interface AreaDragReader {
  readonly types: Iterable<string> | ArrayLike<string>;
  getData(type: string): string;
}

function isWorkspaceAreaDragPayload(value: unknown): value is WorkspaceAreaDragPayload {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const payload = value as Record<string, unknown>;
  return (
    typeof payload.workspaceKey === "string" &&
    payload.workspaceKey.trim().length > 0 &&
    (payload.area === "code" || payload.area === "chat")
  );
}

/** Dragover exposes MIME types; payload bytes are validated when the browser admits a drop. */
export function hasWorkspaceAreaDragType(dataTransfer: Pick<AreaDragReader, "types">): boolean {
  return Array.from(dataTransfer.types).includes(WORKSPACE_AREA_DRAG_MIME);
}

export function writeWorkspaceAreaDragPayload(
  dataTransfer: { setData(type: string, value: string): void },
  payload: WorkspaceAreaDragPayload,
): boolean {
  if (!isWorkspaceAreaDragPayload(payload)) return false;
  try {
    dataTransfer.setData(
      WORKSPACE_AREA_DRAG_MIME,
      JSON.stringify({ workspaceKey: payload.workspaceKey, area: payload.area }),
    );
    return true;
  } catch {
    return false;
  }
}

export function readWorkspaceAreaDragPayload(
  dataTransfer: AreaDragReader,
  workspaceKey: string,
): WorkspaceAreaDragPayload | null {
  try {
    if (!hasWorkspaceAreaDragType(dataTransfer)) return null;
    const payload: unknown = JSON.parse(dataTransfer.getData(WORKSPACE_AREA_DRAG_MIME));
    return isWorkspaceAreaDragPayload(payload) && payload.workspaceKey === workspaceKey
      ? { workspaceKey: payload.workspaceKey, area: payload.area }
      : null;
  } catch {
    return null;
  }
}
