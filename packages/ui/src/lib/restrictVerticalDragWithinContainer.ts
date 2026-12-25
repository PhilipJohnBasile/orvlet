import type { Modifier } from "@dnd-kit/core";

/* Vertical drag limit for the task list: lock the horizontal position and keep the drag inside its
   container (activeNode.parentElement). It lives in an independent module rather than inside
   SortableWorkspaceSidebar because the sidebar group needed the same limitation, and that component's
   WorkspaceSidebarItem dependency chain is not suitable for a displayed component to import directly. */
export const restrictVerticalDragWithinContainer: Modifier = ({
  transform,
  draggingNodeRect,
  activeNodeRect,
  containerNodeRect,
  windowRect,
}) => {
  const nodeRect = draggingNodeRect ?? activeNodeRect;
  const boundaryRect = containerNodeRect ?? windowRect;
  if (!nodeRect || !boundaryRect) {
    return {
      ...transform,
      x: 0,
    };
  }

  const minY = boundaryRect.top - nodeRect.top;
  const maxY = boundaryRect.bottom - nodeRect.bottom;
  const clampedY = Math.min(Math.max(transform.y, minY), maxY);

  return {
    ...transform,
    x: 0,
    y: clampedY,
  };
};
