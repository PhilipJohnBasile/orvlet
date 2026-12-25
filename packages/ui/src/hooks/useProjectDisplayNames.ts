// Custom project display names (specs/sidebar-organization.md): reads the settings record and
// writes renames through the settings service, so every window shows the same name.

import { useCallback } from "react";
import { useSettings } from "@/hooks/useSettingService.js";
import {
  resolveProjectDisplayName,
  withProjectDisplayName,
  type ProjectDisplayNames,
  type ProjectNameSource,
} from "@/lib/projectDisplayName.js";

export function useProjectDisplayNames(): {
  names: ProjectDisplayNames | undefined;
  resolve: (source: ProjectNameSource, folderLabel: string) => string;
  setProjectDisplayName: (source: ProjectNameSource, name: string, folderLabel: string) => Promise<void>;
} {
  const { settings, update } = useSettings();
  const names = settings?.projectDisplayNames;

  const resolve = useCallback(
    (source: ProjectNameSource, folderLabel: string) => resolveProjectDisplayName(names, source, folderLabel),
    [names],
  );

  const setProjectDisplayName = useCallback(
    async (source: ProjectNameSource, name: string, folderLabel: string) => {
      await update({ projectDisplayNames: withProjectDisplayName(names, source, name, folderLabel) });
    },
    [names, update],
  );

  return { names, resolve, setProjectDisplayName };
}
