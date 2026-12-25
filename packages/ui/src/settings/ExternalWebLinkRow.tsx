// Settings → Browser Use → "Links from other apps" (specs/default-web-browser.md): what happens to a link or HTML file another
// app hands to Orvlet once the user chose it as the default web browser in System Settings.
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

export function ExternalWebLinkRow() {
  const { settings, update } = useSettings();
  const mode = settings?.externalWebLinkMode ?? "tab";
  return (
    <SettingsRow
      label="Links and HTML files from other apps"
      description="Orvlet appears in System Settings → Desktop & Dock → Default web browser, where only you can choose it; it never sets itself. Once chosen, a link another app opens, or an HTML file opened from Finder, is handled like this."
      control={
        <Select
          value={mode}
          disabled={!settings}
          onValueChange={(value) =>
            void update({ externalWebLinkMode: value as "tab" | "task" }).catch((error: unknown) =>
              logger.warn("[external-links] saving the setting failed", { error: error instanceof Error ? error.message : String(error) }),
            )
          }
        >
          <SelectTrigger aria-label="Links and HTML files from other apps" data-testid="settings-external-web-link-mode" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="tab">Open as a tab in the active task</SelectItem>
            <SelectItem value="task">Start a new task with the page open</SelectItem>
          </SelectContent>
        </Select>
      }
    />
  );
}
