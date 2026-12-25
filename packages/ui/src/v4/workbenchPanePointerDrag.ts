// Pointer transport for pane-reorder drags (specs/desktop-windows.md, "Moving panes
// by drag"): the HTML5 drag in workbenchDragDrop.ts cannot be driven by pen/touch or
// by synthetic pointer input, so the grip also starts a pointer drag that hit-tests
// registered pane rectangles and resolves to the same swap transition. A drop is a
// whole-pane hit on a different pane; the source pane never previews or accepts itself.
import { canSwapPaneOnDrop } from "@/v4/workbenchDragDrop.js";

interface PanePointerDropTargetController {
  onPreview: (preview: boolean) => void;
  onDrop: (sourcePaneId: string) => void;
}

interface PanePointerDropTarget {
  paneId: string;
  element: Pick<HTMLElement, "getBoundingClientRect">;
  controller: PanePointerDropTargetController;
}

const targets = new Set<PanePointerDropTarget>();
let previewedTarget: PanePointerDropTarget | null = null;

function clearPreview(): void {
  previewedTarget?.controller.onPreview(false);
  previewedTarget = null;
}

export function registerWorkbenchPanePointerDropTarget(
  paneId: string,
  element: Pick<HTMLElement, "getBoundingClientRect">,
  controller: PanePointerDropTargetController,
): () => void {
  const target: PanePointerDropTarget = { paneId, element, controller };
  targets.add(target);
  return () => {
    if (previewedTarget === target) {
      clearPreview();
    }
    targets.delete(target);
  };
}

/** The registered pane under the point that may accept a swap from `sourcePaneId`. */
export function resolvePanePointerDropTarget(
  sourcePaneId: string,
  clientX: number,
  clientY: number,
): string | null {
  for (const target of targets) {
    if (!canSwapPaneOnDrop(sourcePaneId, target.paneId)) {
      continue;
    }
    const rect = target.element.getBoundingClientRect();
    if (
      rect.width > 0 &&
      rect.height > 0 &&
      clientX >= rect.left &&
      clientX <= rect.right &&
      clientY >= rect.top &&
      clientY <= rect.bottom
    ) {
      return target.paneId;
    }
  }
  return null;
}

function targetFor(sourcePaneId: string, clientX: number, clientY: number): PanePointerDropTarget | null {
  const paneId = resolvePanePointerDropTarget(sourcePaneId, clientX, clientY);
  if (!paneId) {
    return null;
  }
  for (const target of targets) {
    if (target.paneId === paneId) {
      return target;
    }
  }
  return null;
}

export function updateWorkbenchPanePointerDrag(
  sourcePaneId: string,
  clientX: number,
  clientY: number,
): boolean {
  const target = targetFor(sourcePaneId, clientX, clientY);
  if (!target) {
    clearPreview();
    return false;
  }
  if (previewedTarget !== target) {
    clearPreview();
    previewedTarget = target;
    target.controller.onPreview(true);
  }
  return true;
}

export function finishWorkbenchPanePointerDrag(
  sourcePaneId: string,
  clientX: number,
  clientY: number,
): boolean {
  const target = targetFor(sourcePaneId, clientX, clientY);
  clearPreview();
  if (!target) {
    return false;
  }
  target.controller.onDrop(sourcePaneId);
  return true;
}

export function cancelWorkbenchPanePointerDrag(): void {
  clearPreview();
}
