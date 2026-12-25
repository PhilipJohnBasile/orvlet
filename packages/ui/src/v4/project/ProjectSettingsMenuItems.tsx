/**
 * Project menu "Project settings" entries (specs/ui-in-context-settings.md, P4-2). Each opens the project
 * settings dialog on its section, scoped to the project whose menu was used; nothing is copied or renamed.
 */
import { SlidersHorizontal } from "lucide-react";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu.js";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";
import { projectSettingsEntries, type ProjectSettingsEntryId } from "@/v4/project/projectSettingsEntries.js";

export function ProjectSettingsMenuItems({
  remote,
  onOpen,
}: {
  remote: boolean;
  /** Opens the project settings dialog on that section; without it the Settings page opens. */
  onOpen?: (entry: ProjectSettingsEntryId) => void;
}) {
  const openSettingsTab = useOptionalTabStore((state) => state.openSettingsTab);
  const entries = projectSettingsEntries({ remote });
  if (entries.length === 0) return null;
  return (
    <>
      {entries.map((entry) => (
        <DropdownMenuItem
          key={entry.id}
          data-testid={`project-menu-settings-${entry.id}`}
          onSelect={() => {
            if (onOpen) {
              onOpen(entry.id);
              return;
            }
            setPendingSettingsSectionIntent(entry.section);
            openSettingsTab?.();
          }}
        >
          <SlidersHorizontal className="h-3.5 w-3.5" />
          {entry.label}
        </DropdownMenuItem>
      ))}
      <DropdownMenuSeparator />
    </>
  );
}
