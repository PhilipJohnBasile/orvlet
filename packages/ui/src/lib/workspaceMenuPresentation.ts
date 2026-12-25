/**
 * Presentation rules for the project chooser in the new-task composer header.
 *
 * - The search field is only useful when there is at least one project to search.
 * - "No matching workspaces" is shown only for a non-empty query without results; an empty
 *   query never produces a "no match" message.
 * - The separator above the fixed actions is shown only when something is listed above it.
 */
export interface WorkspaceMenuListPresentation {
  showSearch: boolean;
  showNoMatches: boolean;
  showSeparator: boolean;
}

export function resolveWorkspaceMenuListPresentation({
  availableProjectCount,
  visibleProjectCount,
  searchQuery,
}: {
  /** Projects listable with an empty query. */
  availableProjectCount: number;
  /** Projects listed for the current query. */
  visibleProjectCount: number;
  searchQuery: string;
}): WorkspaceMenuListPresentation {
  const hasQuery = searchQuery.trim().length > 0;
  const showNoMatches = hasQuery && visibleProjectCount === 0;
  return {
    showSearch: availableProjectCount > 0 || hasQuery,
    showNoMatches,
    showSeparator: visibleProjectCount > 0 || showNoMatches,
  };
}
