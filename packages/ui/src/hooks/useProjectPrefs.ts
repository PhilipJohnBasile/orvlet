// Project pin, archive and icon (specs/sidebar-organization.md, row 3039): reads the settings
// record and writes changes through the settings service, so every window shows the same state.
import { useCallback } from "react";
import { useSettings } from "@/hooks/useSettingService.js";
import {
  isProjectArchived,
  isProjectPinned,
  projectPrefKey,
  withProjectPref,
  type ProjectPrefSource,
  type ProjectPrefs,
} from "@/lib/projectPrefs.js";
import type { ProjectIconSetting } from "@orvlet/shared";

export function useProjectPrefs(): {
  prefs: ProjectPrefs | undefined;
  isPinned: (source: ProjectPrefSource) => boolean;
  isArchived: (source: ProjectPrefSource) => boolean;
  setPinned: (source: ProjectPrefSource, pinned: boolean) => Promise<void>;
  setArchived: (source: ProjectPrefSource, archived: boolean) => Promise<void>;
  setIcon: (source: ProjectPrefSource, icon: ProjectIconSetting | null) => Promise<void>;
} {
  const { settings, update } = useSettings();
  const prefs = settings?.projectPrefs;
  const isPinned = useCallback((source: ProjectPrefSource) => isProjectPinned(prefs, projectPrefKey(source)), [prefs]);
  const isArchived = useCallback(
    (source: ProjectPrefSource) => isProjectArchived(prefs, projectPrefKey(source)),
    [prefs],
  );
  const setPinned = useCallback(
    async (source: ProjectPrefSource, pinned: boolean) => {
      await update({ projectPrefs: withProjectPref(prefs, projectPrefKey(source), { pinned }) });
    },
    [prefs, update],
  );
  const setArchived = useCallback(
    async (source: ProjectPrefSource, archived: boolean) => {
      await update({ projectPrefs: withProjectPref(prefs, projectPrefKey(source), { archived }) });
    },
    [prefs, update],
  );
  const setIcon = useCallback(
    async (source: ProjectPrefSource, icon: ProjectIconSetting | null) => {
      await update({ projectPrefs: withProjectPref(prefs, projectPrefKey(source), { icon }) });
    },
    [prefs, update],
  );
  return { prefs, isPinned, isArchived, setPinned, setArchived, setIcon };
}
