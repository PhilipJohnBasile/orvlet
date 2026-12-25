import { createContext, useContext } from "react";

/** Opens or creates the project a settings section needs, when the host offers that action. */
export const SettingsOpenWorkspaceContext = createContext<(() => void) | null>(null);

export function useSettingsOpenWorkspace(): (() => void) | null {
  return useContext(SettingsOpenWorkspaceContext);
}
