// Settings as Command Center results (specs/ui-redesign.md, row P0-1): switches and choices change inline,
// settings pages open on their page.
import { useMemo } from "react";
import { describeAppSettingFields } from "@orvlet/shared/validationAppSettings";
import { CommandGroup, CommandItem } from "@/components/ui/command.js";
import { toast } from "@/components/ui/toast.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  buildSettingsSearchEntries,
  formatSettingValue,
  nextSettingChoice,
  searchSettingsEntries,
  type SettingsSearchEntry,
} from "@/lib/settingsSearch.js";
import { setPendingSettingsSection, type SettingsSectionId } from "@/lib/settingsNavigation.js";
import { logger } from "@/logger.js";
import { quickPickItemClassName, quickPickMetadataClassName } from "@/quickpick/quickPickStyles.js";
import { createSettingsPageConfig } from "@/settings/settingsPageConfig.js";
import { settingsSearchSections } from "@/settings/settingsSidebarFilter.js";
import { useTabStore } from "@/store/TabStoreProvider.js";

const SETTINGS_RESULT_LIMIT = 6;

export function useSettingsSearchMatches(query: string): SettingsSearchEntry[] {
  const { intl } = useOrvletIntl();
  const entries = useMemo(() => {
    // Pages carry the sidebar filter's search terms (specs/settings-structure.md, "Search terms").
    const sections = settingsSearchSections(createSettingsPageConfig({ isDesktop: true }).settingsSections, (id) =>
      intl.formatMessage({ id }),
    );
    return buildSettingsSearchEntries(describeAppSettingFields(), sections);
  }, [intl]);
  return useMemo(() => searchSettingsEntries(entries, query, SETTINGS_RESULT_LIMIT), [entries, query]);
}

export function CommandCenterSettingsResults({
  matches,
  onClose,
}: {
  matches: SettingsSearchEntry[];
  onClose: () => void;
}) {
  const { settings, update } = useSettings();
  const openSettingsTab = useTabStore((state) => state.openSettingsTab);
  if (matches.length === 0) return null;
  const record = (settings ?? {}) as Record<string, unknown>;

  const choose = async (entry: SettingsSearchEntry) => {
    if (entry.kind === "section") {
      setPendingSettingsSection(entry.section as SettingsSectionId);
      openSettingsTab();
      onClose();
      return;
    }
    const key = entry.key!;
    const next = entry.kind === "boolean" ? record[key] !== true : nextSettingChoice(entry.options ?? [], record[key]);
    if (next === undefined) return;
    try {
      await update({ [key]: next } as never);
    } catch (error) {
      logger.warn("[settings-search] saving a setting failed", { key, error: String(error) });
      toast(`${entry.label} could not be saved.`, { variant: "warning" });
    }
  };

  return (
    <CommandGroup heading="Settings" data-testid="command-center-settings">
      {matches.map((entry) => (
        <CommandItem
          key={entry.id}
          value={`${entry.id} ${entry.label}`}
          className={quickPickItemClassName}
          data-testid={`command-center-setting-${entry.key ?? entry.id}`}
          onSelect={() => void choose(entry)}
        >
          <span className="min-w-0 flex-1 truncate">{entry.label}</span>
          <span className={quickPickMetadataClassName} data-testid="command-center-setting-value">
            {entry.kind === "section" ? "Open" : formatSettingValue(entry, record[entry.key!])}
          </span>
        </CommandItem>
      ))}
    </CommandGroup>
  );
}
