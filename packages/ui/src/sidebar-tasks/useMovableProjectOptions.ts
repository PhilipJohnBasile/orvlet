// Reads open writable local projects for "Move to project…" pickers (specs/sidebar-organization.md).
import { useMemo } from "react";
import { useProjectDisplayNames } from "@/hooks/useProjectDisplayNames.js";
import { useProjectPrefs } from "@/hooks/useProjectPrefs.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";
import type { TaskMutationTarget } from "@/sidebar-tasks/taskMutations.js";
import {
  isRemoteTaskTarget,
  listMovableLocalProjects,
  type ProjectMoveOption,
} from "@/sidebar-tasks/taskProjectMove.js";

export function useMovableProjectOptions(selectedTargets: readonly TaskMutationTarget[]): {
  options: ProjectMoveOption[];
  hasRemoteSelected: boolean;
} {
  const tabs = useOptionalTabStore((state) => state.tabs);
  const { names } = useProjectDisplayNames();
  const { prefs } = useProjectPrefs();
  return useMemo(
    () => ({
      options: listMovableLocalProjects({
        tabs,
        displayNames: names,
        projectPrefs: prefs,
        selectedTargets,
      }),
      hasRemoteSelected: selectedTargets.some(isRemoteTaskTarget),
    }),
    [names, prefs, selectedTargets, tabs],
  );
}
