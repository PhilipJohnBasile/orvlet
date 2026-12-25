// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3144: Settings > General > Title instructions. Wording the user wants in task titles (a length, an identifier
// first, a language). It is layered like the other project settings: this device, or one project's own value.
// Row 3193: the value under the Settings target (device, one project, or all open projects as Mixed) comes from
// the pure view in titleInstructionsLayers.ts; Reset all clears only this wording from every project.
import { useState } from "react";
import { Textarea } from "@/components/ui/textarea.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SettingLayersIcon } from "@/settings/SettingLayersIcon.js";
import { clearTitleInstructionOverrides } from "@/settings/titleInstructionOverrides.js";
import { useSettingsProjects } from "@/settings/SettingsScopeBar.js";
import { useSettingsScopeStore } from "@/settings/settingsScopeStore.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { titleInstructionsView } from "@/settings/titleInstructionsLayers.js";
import { TITLE_INSTRUCTIONS_MAX_CHARS } from "@/v4/taskTitleRegeneration.js";

export function TitleInstructionsRow() {
  const { settings, update } = useSettings();
  const target = useSettingsScopeStore((state) => state.target);
  const projects = useSettingsProjects();
  const overrides = settings?.projectSettingOverrides ?? {};
  const projectKey = target.kind === "project" ? target.key : null;
  const view = titleInstructionsView({
    target,
    projectKeys: projects.map((project) => project.key),
    environment: settings?.titleInstructions,
    projectValues: Object.fromEntries(projects.map((project) => [project.key, overrides[project.key]?.titleInstructions])),
  });
  const { resolved, mixed } = view;
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? view.shown;
  const applies = target.kind === "all" ? "every open project" : target.kind === "project" ? target.label : "this device";
  const writeProject = (key: string, value: string | undefined) => {
    const next = { ...overrides };
    const entry = { ...next[key] };
    if (value === undefined || !value.trim()) delete entry.titleInstructions;
    else entry.titleInstructions = value.trim();
    if (Object.keys(entry).length === 0) delete next[key];
    else next[key] = entry;
    return update({ projectSettingOverrides: next });
  };
  const commit = () => {
    if (draft === null) return;
    const value = draft.trim().slice(0, TITLE_INSTRUCTIONS_MAX_CHARS);
    setDraft(null);
    const save =
      target.kind === "project"
        ? writeProject(target.key, value)
        : target.kind === "all"
          ? update({
              projectSettingOverrides: value
                ? Object.fromEntries(projects.map((project) => [project.key, { ...overrides[project.key], titleInstructions: value }]))
                : clearTitleInstructionOverrides(overrides),
            })
          : update({ titleInstructions: value });
    void save.catch((error: unknown) => logger.warn("[settings] could not save the title instructions", error));
  };
  const resetAllToInherit = () => {
    void update({ projectSettingOverrides: clearTitleInstructionOverrides(overrides) }).catch((error: unknown) =>
      logger.warn("[settings] could not reset the title instructions", error),
    );
  };
  return (
    <SettingsRow
      label="Title instructions"
      description={`Wording you want in task titles, for example "start with the ticket number" or "under six words". Used by Regenerate title in a task's menu. Changes apply to ${applies}.`}
      control={
        <div className="flex w-80 flex-col items-end gap-1">
          <SettingLayersIcon
            resolved={resolved}
            mixed={mixed}
            format={(value) => (value ? `"${value.slice(0, 24)}${value.length > 24 ? "…" : ""}"` : "none")}
            overridingProjects={target.kind === "device" ? projects.filter((project) => overrides[project.key]?.titleInstructions?.trim()).map((project) => project.label) : undefined}
            onResetAll={target.kind === "device" ? resetAllToInherit : undefined}
            onReset={
              !view.canReset
                ? undefined
                : projectKey
                  ? () => void writeProject(projectKey, undefined)
                  : resetAllToInherit
            }
          />
          <Textarea
            aria-label="Title instructions"
            data-testid="settings-title-instructions"
            className="min-h-16 w-full text-ui-sm"
            maxLength={TITLE_INSTRUCTIONS_MAX_CHARS}
            placeholder={mixed ? "Different for each project; type to set one value for every open project" : undefined}
            value={shown}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commit}
          />
        </div>
      }
    />
  );
}
