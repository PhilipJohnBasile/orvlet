// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Settings → Model providers → Visible models (specs/model-picker-visibility.md, row 2081): every model
// with a switch and a pin, a search field and provider groups that collapse with match counts. Hidden
// models leave the composer's picker, its recents and its search; the task's current model stays.
import { useCallback, useMemo, useState } from "react";
import { ChevronRightIcon, PinIcon } from "lucide-react";
import {
  modelPickerVisibilityToSetting,
  isModelHidden,
  isModelPinned,
  normalizeModelPickerVisibility,
  setModelHidden,
  setModelPinned,
  type ModelPickerRef,
} from "@orvlet/shared/model-picker-visibility";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Switch } from "@/components/ui/switch.js";
import { toast } from "@/components/ui/toast.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { searchModelGroups, modelItemRef } from "@/lib/modelPickerModel.js";
import { logger } from "@/logger.js";
import type { ModelSelectGroup } from "@/ModelConfigSelect.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { ModelMark, ProviderMark } from "@/components/ui/ModelMark.js";

export function VisibleModelsSettings({ modelGroups }: { modelGroups: readonly ModelSelectGroup[] }) {
  const { settings, update } = useSettings();
  const visibility = useMemo(() => normalizeModelPickerVisibility(settings?.modelPickerVisibility), [settings?.modelPickerVisibility]);
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const searching = query.trim().length > 0;
  const shown = useMemo(
    () =>
      searching
        ? searchModelGroups(modelGroups, query)
        : modelGroups.map((group) => ({ group, items: group.items, matchCount: group.items.length })),
    [modelGroups, query, searching],
  );
  const save = useCallback(
    async (next: ReturnType<typeof normalizeModelPickerVisibility>) => {
      try {
        // Nothing hidden and nothing pinned is stored as an empty value.
        await update({ modelPickerVisibility: modelPickerVisibilityToSetting(next) ?? {} });
      } catch (error) {
        logger.warn("[VisibleModelsSettings] settings update failed", { error });
        toast("Could not save the model list.", { variant: "warning" });
      }
    },
    [update],
  );
  const hiddenCount = visibility.hidden.length;
  return (
    <section className="space-y-3" data-testid="visible-models-section">
      <div>
        <h3 className="text-ui-base font-medium text-foreground">Visible models</h3>
        <p className="mt-1 text-ui-base leading-6 text-foreground-subtle">
          Turn a model off to remove it from the model picker, its recent list and its search. A task keeps the model it
          is using. Pin a model to list it first.{hiddenCount > 0 ? ` ${hiddenCount} hidden.` : ""}
        </p>
      </div>
      <Input
        type="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder="Search models"
        aria-label="Search models"
        data-testid="visible-models-search"
      />
      <SettingsGroupCard>
        {shown.length === 0 ? (
          <p className="px-4 py-3 text-ui-base text-foreground-subtle">
            {modelGroups.length === 0 ? "No models are set up yet." : "No model matches."}
          </p>
        ) : (
          shown.map(({ group, items, matchCount }) => {
            const open = searching || !collapsed.has(group.key);
            return (
              <div key={group.key} className="border-t border-border first:border-t-0" data-visible-models-group={group.key}>
                <button
                  type="button"
                  className="flex w-full items-center gap-2 px-4 py-2 text-left text-ui-base font-medium text-foreground"
                  aria-expanded={open}
                  onClick={() =>
                    setCollapsed((previous) => {
                      const next = new Set(previous);
                      if (next.has(group.key)) next.delete(group.key);
                      else next.add(group.key);
                      return next;
                    })
                  }
                >
                  <ChevronRightIcon className={`size-4 transition-transform ${open ? "rotate-90" : ""}`} aria-hidden="true" />
                  <ProviderMark logo={group.logo} label={group.label} className="size-4" />
                  <span className="min-w-0 flex-1 truncate">{group.label}</span>
                  <span className="text-ui-sm text-foreground-subtle" data-visible-models-count="">
                    {searching ? `${matchCount} of ${group.items.length}` : String(group.items.length)}
                  </span>
                </button>
                {open ? (
                  <ul className="pb-1">
                    {items.map((item) => {
                      const ref: ModelPickerRef | null = modelItemRef(item);
                      if (!ref) return null;
                      const hidden = isModelHidden(visibility, ref);
                      const pinned = isModelPinned(visibility, ref);
                      return (
                        <li key={item.key} className="flex items-center gap-3 px-4 py-1.5" data-visible-model={item.value}>
                          <ModelMark label={item.name} providerLabel={item.providerLabel} className="size-4" />
                          <span className="min-w-0 flex-1 truncate text-ui-base text-foreground" title={item.title ?? item.name}>
                            {item.name}
                          </span>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            aria-label={`${pinned ? "Unpin" : "Pin"} ${item.name}`}
                            aria-pressed={pinned}
                            className={pinned ? "text-foreground" : "text-foreground-subtlest"}
                            onClick={() => void save(setModelPinned(visibility, ref, !pinned))}
                          >
                            <PinIcon className="size-3.5" aria-hidden="true" />
                          </Button>
                          <Switch
                            aria-label={`Show ${item.name} in the model picker`}
                            checked={!hidden}
                            onCheckedChange={(on) => void save(setModelHidden(visibility, ref, !on))}
                          />
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </div>
            );
          })
        )}
      </SettingsGroupCard>
    </section>
  );
}
