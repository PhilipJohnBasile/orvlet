// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Settings → Appearance → Layout presets (specs/layout-presets.md).
import { useCallback, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import {
  BALANCED_PRESET_ID,
  BUILT_IN_LAYOUT_PRESETS,
  LAYOUT_PRESETS_STORAGE_KEY,
  appliedLayoutPresetId,
  deleteUserLayoutPreset,
  resolveLayoutPreset,
  sanitizeUserLayoutPresets,
  saveUserLayoutPreset,
  type UserLayoutPreset,
} from "@/lib/layoutPresets.js";
import { useEdgeRailStore } from "@/lib/edgeRail.js";
import { useSidePaneGroupGeometryBridge } from "@/lib/sidePaneGroupGeometry.js";
import { useSidePaneRegionLayoutStore } from "@/lib/sidePaneRegionLayoutStore.js";
import { logger } from "@/logger.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import {
  BOTTOM_ALIGNMENTS,
  describeBottomAlignment,
  isBottomAlignment,
  useBottomAlignmentStore,
} from "@/lib/bottomAlignment.js";

function readPresets(): UserLayoutPreset[] {
  try {
    const raw = localStorage.getItem(LAYOUT_PRESETS_STORAGE_KEY);
    return raw ? sanitizeUserLayoutPresets(JSON.parse(raw)) : [];
  } catch {
    return [];
  }
}

function writePresets(presets: readonly UserLayoutPreset[]): void {
  try {
    localStorage.setItem(LAYOUT_PRESETS_STORAGE_KEY, JSON.stringify(presets));
  } catch (error) {
    logger.warn("[layout-presets] could not save presets", error);
  }
}

export function LayoutPresetsGroup() {
  const confirm = useConfirmDialog();
  const live = useSidePaneRegionLayoutStore();
  const [userPresets, setUserPresets] = useState<UserLayoutPreset[]>(readPresets);
  const [name, setName] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const liveGroups = useSidePaneGroupGeometryBridge((state) => state.live);
  const appliedId = appliedLayoutPresetId(live, userPresets, liveGroups);
  const edgeRailEnabled = useEdgeRailStore((state) => state.enabled);
  const bottomAlignment = useBottomAlignmentStore((state) => state.alignment);

  const apply = useCallback(
    async (id: string, mode: "apply" | "reset") => {
      const preset = resolveLayoutPreset(userPresets, id);
      if (!preset) return;
      const confirmed = await confirm({
        title: mode === "reset" ? "Reset layout?" : `Apply the ${preset.name} layout?`,
        description: "This changes where the side pane sits and how its regions are split. Open tabs and files are kept.",
        confirmLabel: mode === "reset" ? "Reset" : "Apply",
      });
      if (!confirmed) return;
      useSidePaneRegionLayoutStore.getState().applyFrame(preset.frame);
      if (preset.frame.groups !== undefined) {
        useSidePaneGroupGeometryBridge.getState().request(preset.frame.groups);
      }
    },
    [confirm, userPresets],
  );

  const save = useCallback(() => {
    const result = saveUserLayoutPreset(userPresets, name, live, () => crypto.randomUUID(), liveGroups);
    if (!result.ok) {
      setMessage(result.reason);
      return;
    }
    setUserPresets(result.presets);
    writePresets(result.presets);
    setName("");
    setMessage(null);
  }, [live, liveGroups, name, userPresets]);

  const remove = useCallback(
    (id: string) => {
      const next = deleteUserLayoutPreset(userPresets, id);
      setUserPresets(next);
      writePresets(next);
    },
    [userPresets],
  );

  const cards = [
    ...BUILT_IN_LAYOUT_PRESETS.map((preset) => ({ ...preset, removable: false })),
    ...userPresets.map((preset) => ({
      id: preset.id,
      name: preset.name,
      description: "Saved layout",
      removable: true,
    })),
  ];

  return (
    <SettingsSubsection
      title="Layout presets"
      description="Apply a named layout, or save the current one. Applying asks once and never closes tabs."
    >
      <ul className="grid gap-2" data-testid="layout-presets">
        {cards.map((card) => (
          <li
            key={card.id}
            data-layout-preset={card.id}
            data-applied={appliedId === card.id ? "" : undefined}
            className="flex items-center justify-between gap-3 rounded-lg border border-border p-3"
          >
            <div className="min-w-0">
              <div className="text-ui-base font-medium text-foreground">
                {card.name}
                {appliedId === card.id ? (
                  <span className="ml-2 text-ui-sm text-foreground-subtle">Applied</span>
                ) : null}
              </div>
              <div className="text-ui-sm text-foreground-subtle">{card.description}</div>
            </div>
            <div className="flex shrink-0 gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={appliedId === card.id}
                onClick={() => void apply(card.id, "apply")}
              >
                Apply
              </Button>
              {card.removable ? (
                <Button type="button" size="sm" variant="ghost" onClick={() => remove(card.id)}>
                  Delete
                </Button>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
      <div className="flex items-center gap-2">
        <input
          aria-label="Preset name"
          className="h-8 min-w-0 flex-1 rounded-md border border-border bg-transparent px-2 text-ui-base"
          value={name}
          placeholder="Name for the current layout"
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") save();
          }}
        />
        <Button type="button" size="sm" variant="outline" onClick={save}>
          Save current layout
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => void apply(BALANCED_PRESET_ID, "reset")}>
          Reset layout
        </Button>
      </div>
      <SettingsRow
        label="Bottom pane alignment"
        description="How far the terminal spans: the conversation only, the conversation and the sidebar, the conversation and the side pane, or the full window width. A column the terminal does not span keeps its full height."
        control={
          <Select
            value={bottomAlignment}
            onValueChange={(value) => {
              if (isBottomAlignment(value)) useBottomAlignmentStore.getState().setAlignment(value);
            }}
          >
            <SelectTrigger
              size="lg"
              aria-label="Bottom pane alignment"
              className="w-56 min-w-0 justify-between"
              data-testid="settings-bottom-alignment"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {BOTTOM_ALIGNMENTS.map((option) => (
                <SelectItem key={option} value={option}>
                  {describeBottomAlignment(option)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      <SwitchRow
        label="Show edge rails"
        description="A narrow toolbar rail on the sidebar, the side pane and the terminal, with icons grouped per pane. The pressed icon is what the pane shows; pressing it again folds the pane, and dragging an icon onto a boundary between groups opens a new pane there."
        checked={edgeRailEnabled}
        onChange={(next) => useEdgeRailStore.getState().setEnabled(next)}
      />
      {message ? <p className="text-ui-sm text-foreground-subtle" role="status">{message}</p> : null}
    </SettingsSubsection>
  );
}
