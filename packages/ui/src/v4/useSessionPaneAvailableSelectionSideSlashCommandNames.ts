// Available selection-side slash-command names for SessionPane
// (extracted from SessionPane.tsx, row 3494). The memo only filters
// the side-chat names against the CLI catalog; no pane state is
// written.
import { useMemo } from "react";

export interface SessionPaneAvailableSelectionSideSlashCommandNamesInput {
  cliSlashCommandNames: ReadonlySet<string>;
}

export function useSessionPaneAvailableSelectionSideSlashCommandNames({
  cliSlashCommandNames,
}: SessionPaneAvailableSelectionSideSlashCommandNamesInput) {
  const availableSelectionSideSlashCommandNames = useMemo(
    () => ["side", "btw"].filter((name) => !cliSlashCommandNames.has(name)),
    [cliSlashCommandNames],
  );
  return { availableSelectionSideSlashCommandNames };
}
