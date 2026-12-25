// CLI slash-command names for SessionPane (extracted from
// SessionPane.tsx, row 3494). The memo only normalizes the CLI
// catalog names; no pane state is written.
import { useMemo } from "react";
import { normalizeSlashCommandValue } from "@/slashCommandHelpers.js";

export interface SessionPaneCliSlashCommandNamesInput {
  slashCommands: readonly { name: string }[] | null | undefined;
}

export function useSessionPaneCliSlashCommandNames({
  slashCommands,
}: SessionPaneCliSlashCommandNamesInput) {
  const cliSlashCommandNames = useMemo(
    () =>
      new Set(
        (slashCommands ?? []).map((command) =>
          normalizeSlashCommandValue(command.name).toLowerCase(),
        ),
      ),
    [slashCommands],
  );
  return { cliSlashCommandNames };
}
