// Split-or-pane header flag for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only checks the
// header affordances; no pane state is written.
export interface HasSplitOrPaneHeaderInput {
  onPaneDragStart: unknown;
  onPanePointerDown: unknown;
  onSplitRight: unknown;
  onSplitDown: unknown;
  onSplitDownFullWidth: unknown;
  bottomSpan: unknown;
  onToggleBottomSpan: unknown;
  workspaceBadge: unknown;
  onClosePane: unknown;
  snapshot: { config: { externalAgent?: { idleCompactionMode?: unknown; lastPromptAt?: unknown } | null } } | null | undefined;
  taskLoopChipVisible: boolean;
  taskLoop: unknown;
  taskLoopService: unknown;
}

export function resolveHasSplitOrPaneHeader({ onPaneDragStart, onPanePointerDown, onSplitRight, onSplitDown, onSplitDownFullWidth, bottomSpan, onToggleBottomSpan, workspaceBadge, onClosePane, snapshot, taskLoopChipVisible, taskLoop, taskLoopService }: HasSplitOrPaneHeaderInput) {
  const hasSplitOrPaneHeader =
    Boolean(onPaneDragStart) ||
    Boolean(onPanePointerDown) ||
    Boolean(onSplitRight) ||
    Boolean(onSplitDown) ||
    Boolean(onSplitDownFullWidth) ||
    Boolean(bottomSpan && onToggleBottomSpan) ||
    Boolean(workspaceBadge) ||
    Boolean(onClosePane) ||
    Boolean(snapshot?.config.externalAgent) ||
    Boolean(
      snapshot?.config.externalAgent?.idleCompactionMode &&
        typeof snapshot.config.externalAgent.lastPromptAt === "number",
    ) ||
    Boolean(taskLoopChipVisible && taskLoop && taskLoopService);
  return { hasSplitOrPaneHeader };
}
