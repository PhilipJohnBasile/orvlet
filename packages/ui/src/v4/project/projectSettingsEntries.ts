/** Pure rules for the project menu "Project settings" entries (specs/ui-in-context-settings.md, P4-2). */
import type { SettingsSectionId } from "@/lib/settingsNavigation.js";

export type ProjectSettingsEntryId = "git" | "projectFolders" | "environments" | "instructionsRules" | "providers";

export interface ProjectSettingsEntry {
  id: ProjectSettingsEntryId;
  label: string;
  section: SettingsSectionId;
}

const ENTRIES: readonly ProjectSettingsEntry[] = [
  { id: "git", label: "Git & worktrees", section: "git" },
  { id: "projectFolders", label: "Project folders", section: "projectFolders" },
  { id: "environments", label: "Environment", section: "environments" },
  { id: "instructionsRules", label: "Instructions & rules", section: "instructionsRules" },
  { id: "providers", label: "Providers", section: "modelProvider" },
];

/** Local projects only: remote projects keep these values on the remote host, so no entries are offered. */
export function projectSettingsEntries(options: { remote: boolean }): ProjectSettingsEntry[] {
  return options.remote ? [] : ENTRIES.map((entry) => ({ ...entry }));
}
