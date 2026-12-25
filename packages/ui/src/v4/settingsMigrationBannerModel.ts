/** Pure rule for the one-time "where settings went" banner (specs/ui-in-context-settings.md, P6-2). */
export interface SettingsMigrationBannerInput {
  /** `settingsSyncFirstRunPromptHandled`: set once first-run setup finished, so unset means a fresh profile. */
  firstRunHandled: boolean | undefined;
  /** `settingsMigrationBannerDismissed`: unset means not dismissed yet. */
  dismissed: boolean | undefined;
}

/** Shown only to a profile that existed before the update and has not dismissed it. */
export function shouldShowSettingsMigrationBanner(input: SettingsMigrationBannerInput): boolean {
  return input.firstRunHandled === true && input.dismissed !== true;
}

export const SETTINGS_MIGRATION_BANNER_ITEMS: readonly string[] = [
  "Terminal font and keep-running: terminal header menu",
  "Git, folders, environment, instructions: project menu",
  "Web search, Computer Use, Browser, Memory: composer tools popover",
  "Usage: status-bar usage chip",
  "Automations: Schedules in the sidebar",
  "Remote control and messaging channels: Remote & channels in the sidebar footer menu",
];
