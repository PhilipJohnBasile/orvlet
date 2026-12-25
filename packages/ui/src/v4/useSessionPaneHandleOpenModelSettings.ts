// Open-model-settings handler for SessionPane (extracted from
// SessionPane.tsx, row 3494). The callback only records the settings
// intent and opens the settings tab; no pane state is written.
import { useCallback } from "react";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";

export interface SessionPaneHandleOpenModelSettingsInput {
  openSettingsTab: () => void;
}

export function useSessionPaneHandleOpenModelSettings({
  openSettingsTab,
}: SessionPaneHandleOpenModelSettingsInput) {
  const handleOpenModelSettings = useCallback(() => {
    setPendingSettingsSectionIntent("modelProvider", { modelProviderId: "__add__" });
    openSettingsTab();
  }, [openSettingsTab]);
  return { handleOpenModelSettings };
}
