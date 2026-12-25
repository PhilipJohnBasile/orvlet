import { create } from "zustand";
import { setPendingSettingsSection } from "./settingsNavigation.js";

export type EditorSettingsFocusTarget = "completions" | "language-servers";

/** One-shot, window-local focus intent consumed after the editor settings controls mount. */
export const useCompletionSettingsFocus = create<{
  pending: boolean;
  target: EditorSettingsFocusTarget | null;
}>(() => ({ pending: false, target: null }));

export function openCompletionSettings(openSettingsTab: () => void): void {
  setPendingSettingsSection("appearance");
  useCompletionSettingsFocus.setState({ pending: true, target: "completions" });
  openSettingsTab();
}

export function openLanguageServerSettings(openSettingsTab?: () => void): void {
  setPendingSettingsSection("appearance");
  useCompletionSettingsFocus.setState({ pending: true, target: "language-servers" });
  openSettingsTab?.();
}
