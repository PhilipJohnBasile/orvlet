// Manage slash-commands projection for SessionPane (extracted
// from SessionPane.tsx, row 3494). The memo only builds the
// /manage command list; no pane state is written.
import { useMemo } from "react";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";
import { buildManageSlashCommands } from "@/v4/manageSlashCommands.js";

export interface SessionPaneManageSlashCommandsInput {
  cliSlashCommandNames: ReadonlySet<string>;
  openSettingsTab: (() => void) | undefined;
}

export function useSessionPaneManageSlashCommands({
  cliSlashCommandNames,
  openSettingsTab,
}: SessionPaneManageSlashCommandsInput) {
  const manageSlashCommands = useMemo(
    () =>
      buildManageSlashCommands({
        cliSlashCommandNames,
        openSection: openSettingsTab
          ? (section) => {
              setPendingSettingsSectionIntent(section);
              openSettingsTab();
            }
          : undefined,
      }),
    [cliSlashCommandNames, openSettingsTab],
  );
  return { manageSlashCommands };
}
