// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3193: the sentence at the top of Settings that says where a change applies: this device, one project, or all
// open projects. Rows that support layers (see SettingLayersIcon) read the target from the same store.
import { useMemo } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useTabStore } from "@/store/TabStoreProvider.js";
import { isWorkspaceTab } from "@/store/tabStore.js";
import { getWorkspaceKey } from "@/lib/workspaceKey.js";
import { useSettingsScopeStore } from "@/settings/settingsScopeStore.js";

export function useSettingsProjects(): Array<{ key: string; label: string; workspacePath: string; workspaceIdentity?: string }> {
  const tabs = useTabStore((state) => state.tabs);
  return useMemo(() => {
    const seen = new Set<string>();
    const projects: Array<{ key: string; label: string; workspacePath: string; workspaceIdentity?: string }> = [];
    for (const tab of tabs.filter(isWorkspaceTab)) {
      const key = getWorkspaceKey(tab.workspacePath, tab.workspaceIdentity);
      if (seen.has(key) || (tab.workspacePurpose !== undefined && tab.workspacePurpose !== "project")) continue;
      seen.add(key);
      projects.push({
        key,
        label: tab.label || key,
        workspacePath: tab.workspacePath,
        ...(tab.workspaceIdentity?.trim() ? { workspaceIdentity: tab.workspaceIdentity.trim() } : {}),
      });
    }
    return projects;
  }, [tabs]);
}

export function SettingsScopeBar() {
  const projects = useSettingsProjects();
  const target = useSettingsScopeStore((state) => state.target);
  const setTarget = useSettingsScopeStore((state) => state.setTarget);
  const value = target.kind === "project" ? `project:${target.key}` : target.kind;
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-ui-base" data-testid="settings-scope-bar">
      <span className="text-foreground-subtle">Changes to the layered settings below apply to</span>
      <Select
        value={value}
        onValueChange={(next) => {
          if (next === "device") setTarget({ kind: "device" });
          else if (next === "all") setTarget({ kind: "all" });
          else {
            const project = projects.find((entry) => `project:${entry.key}` === next);
            if (project) setTarget({ kind: "project", key: project.key, label: project.label });
          }
        }}
      >
        <SelectTrigger aria-label="Settings target" className="w-56" data-testid="settings-scope-target">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="device">this device</SelectItem>
          {projects.length > 1 ? <SelectItem value="all">all open projects</SelectItem> : null}
          {projects.map((project) => (
            <SelectItem key={project.key} value={`project:${project.key}`}>
              {`project ${project.label}`}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
