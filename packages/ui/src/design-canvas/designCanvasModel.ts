// Board model of the design canvas (specs/design-canvas.md). Pure.
import type { ArtifactSummary } from "@orvlet/services";
import { DESIGN_SLIDE_SIZE, isSlideDeckPath } from "@orvlet/shared/design-canvas";

/**
 * The Markdown renderer sets interface text sizes, so a slide lays out on a 640×360 page that is
 * scaled ×2 onto the 1280×720 slide: body text reads at about 28 px of the slide.
 */
export const DESIGN_SLIDE_CONTENT_SCALE = 2;
export const DESIGN_SLIDE_PAGE = {
  width: DESIGN_SLIDE_SIZE.width / DESIGN_SLIDE_CONTENT_SCALE,
  height: DESIGN_SLIDE_SIZE.height / DESIGN_SLIDE_CONTENT_SCALE,
} as const;

/**
 * Zoom factor of a prototype's guest page. A guest's zoom is absolute, while its frame is sized in
 * the window's zoomed interface pixels, so the page lays out at the device width only with the
 * board zoom times the interface zoom.
 */
export function designGuestZoomFactor(boardZoom: number, desktopZoomFactor: number): number {
  const board = Number.isFinite(boardZoom) && boardZoom > 0 ? boardZoom : 1;
  const desktop = Number.isFinite(desktopZoomFactor) && desktopZoomFactor > 0 ? desktopZoomFactor : 1;
  return board * desktop;
}

/** Height kept below the presented slide for its counter and buttons, in CSS pixels. */
export const DESIGN_PRESENTATION_CONTROLS_HEIGHT = 64;

/** Scale of a 1280×720 slide shown as large as fits the window above the presentation controls. */
export function presentationSlideScale(viewportWidth: number, viewportHeight: number): number {
  const width = Number.isFinite(viewportWidth) ? Math.max(0, viewportWidth) : 0;
  const height = Number.isFinite(viewportHeight)
    ? Math.max(0, viewportHeight - DESIGN_PRESENTATION_CONTROLS_HEIGHT)
    : 0;
  const scale = Math.min(
    (width * 0.96) / DESIGN_SLIDE_SIZE.width,
    (height * 0.96) / DESIGN_SLIDE_SIZE.height,
  );
  // A very small window still shows the slide rather than nothing.
  return Math.max(0.1, scale);
}

export interface DesignBoard {
  prototypes: ArtifactSummary[];
  decks: ArtifactSummary[];
  others: ArtifactSummary[];
}

/** Prototypes are HTML artifacts; decks are `.slides.md` Markdown artifacts; the rest are listed. */
export function buildDesignBoard(artifacts: readonly ArtifactSummary[]): DesignBoard {
  const board: DesignBoard = { prototypes: [], decks: [], others: [] };
  for (const artifact of artifacts) {
    if (artifact.kind === "html") board.prototypes.push(artifact);
    else if (artifact.kind === "markdown" && isSlideDeckPath(artifact.path)) board.decks.push(artifact);
    else board.others.push(artifact);
  }
  const byCreated = (left: ArtifactSummary, right: ArtifactSummary) => left.createdAt - right.createdAt;
  board.prototypes.sort(byCreated);
  board.decks.sort(byCreated);
  return board;
}

/** Keys of the presentation view: the next slide index, or "exit". */
export function presentationKey(key: string, index: number, count: number): number | "exit" | null {
  const last = Math.max(0, count - 1);
  switch (key) {
    case "ArrowRight":
    case "ArrowDown":
    case "PageDown":
    case " ":
      return Math.min(last, index + 1);
    case "ArrowLeft":
    case "ArrowUp":
    case "PageUp":
      return Math.max(0, index - 1);
    case "Home":
      return 0;
    case "End":
      return last;
    case "Escape":
      return "exit";
    default:
      return null;
  }
}

/**
 * The presentation's handling of a key press: keys held with Command, Control or Option, keys of
 * an IME composition and keys a window shortcut already handled (`defaultPrevented`, for example
 * Shift+Escape, Clear all unread) are left to the app (null), so one press never does two things.
 */
export function presentationKeyForEvent(
  event: {
    key: string;
    metaKey?: boolean;
    ctrlKey?: boolean;
    altKey?: boolean;
    isComposing?: boolean;
    defaultPrevented?: boolean;
  },
  index: number,
  count: number,
): number | "exit" | null {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.isComposing) {
    return null;
  }
  return presentationKey(event.key, index, count);
}

/** Where the side pane wants to open the design canvas. */
export interface DesignCanvasOpenScope {
  taskId: string | null;
  workspacePath: string;
  workspaceIdentity?: string | undefined;
  remoteSessionId?: string | undefined;
}

/**
 * The window's artifact opener may open the canvas for the side pane only when it serves exactly
 * the same workspace (`workspaceIdentity?.trim() || workspacePath`, path and remote session).
 */
export function designCanvasOpenerServes(
  opener: {
    available: boolean;
    workspacePath?: string | undefined;
    workspaceIdentity?: string | undefined;
    remoteSessionId?: string | undefined;
  } | null,
  scope: DesignCanvasOpenScope,
): boolean {
  if (!opener?.available || !scope.taskId || !scope.workspacePath || !opener.workspacePath) return false;
  const openerKey = opener.workspaceIdentity?.trim() || opener.workspacePath;
  const scopeKey = scope.workspaceIdentity?.trim() || scope.workspacePath;
  return (
    openerKey === scopeKey &&
    opener.workspacePath === scope.workspacePath &&
    (opener.remoteSessionId || undefined) === (scope.remoteSessionId || undefined)
  );
}

/** Path shown to the user: relative to the project when inside it. */
export function projectRelativePath(workspacePath: string, path: string): string {
  const root = workspacePath.endsWith("/") ? workspacePath : `${workspacePath}/`;
  return path.startsWith(root) ? path.slice(root.length) : path;
}

/** How the board's frames load their files: no live bridge, and a slower change check. */
export const DESIGN_FRAME_ARTIFACT_OPTIONS = { live: false, pollIntervalMs: 3_000 } as const;
