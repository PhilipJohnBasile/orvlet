// Pane chrome at top-left flag for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only checks the
// header affordances; no pane state is written.
export interface PaneChromeAtTopLeftInput {
  workspaceBadge: unknown;
  onClosePane: unknown;
  snapshot: { config: { externalAgent?: unknown } } | null | undefined;
  taskLoopChipVisible: boolean;
}

export function resolvePaneChromeAtTopLeft({ workspaceBadge, onClosePane, snapshot, taskLoopChipVisible }: PaneChromeAtTopLeftInput) {
  const paneChromeAtTopLeft =
    Boolean(workspaceBadge) ||
    Boolean(onClosePane) ||
    Boolean(snapshot?.config.externalAgent) ||
    taskLoopChipVisible;
  return { paneChromeAtTopLeft };
}
