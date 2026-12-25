import { useLayoutEffect, useState, type CSSProperties } from "react";
import { Check } from "lucide-react";
import {
  effectiveColorTheme, normalizeAppearancePreferences,
} from "@orvlet/shared/appearance-preferences";
import { colorThemeName, resolveThemeTokens, themeCssVariables, type ThemeAppearance } from "@orvlet/shared/color-themes";
import { Command, CommandDialog, CommandEmpty, CommandInput, CommandItem, CommandList } from "@/components/ui/command.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { applyAppearancePreferences, storeAppearancePreferences } from "@/lib/appearancePreferences.js";
import { previewColorTheme } from "@/lib/colorThemePreview.js";
import { currentThemeAppearance } from "@/lib/colorThemes.js";
import { THEME_CATALOG, themeOverrideSource } from "@/lib/themeCatalog.js";
import type { NamedColorThemeId } from "@/lib/themeBackdrops.js";
import { logger } from "@/logger.js";
import { writeAppearancePatch } from "@/settings/appearanceWrites.js";
import {
  quickPickCommandClassName, quickPickDialogClassName, quickPickItemClassName, quickPickListClassName,
} from "./quickPickStyles.js";

function ThemeSwatches({ id, appearance }: { id: NamedColorThemeId; appearance: ThemeAppearance }) {
  const tokens = resolveThemeTokens(id, undefined, appearance);
  return (
    <span
      aria-hidden="true"
      className={`theme-orvlet-${appearance} flex h-6 w-12 shrink-0 overflow-hidden rounded-md border border-card-border`}
      style={themeCssVariables(tokens, { accentActive: false, increasedContrast: false }) as CSSProperties}
    >
      <span className="flex-1 bg-background" />
      <span className="flex-1 bg-sidebar" />
      <span className="flex-1 bg-brand" />
    </span>
  );
}

export function ColorThemeSwitcher({ onClose }: { onClose: () => void }) {
  const { settings, loading, update } = useSettings();
  const ready = settings !== null;
  const preferences = normalizeAppearancePreferences(settings?.appearancePreferences);
  const root = document.documentElement;
  const appearance = currentThemeAppearance(root);
  const slot = { appearance, level: root.getAttribute("data-contrast") === "more" ? "high" : "default" } as const;
  const current = effectiveColorTheme(preferences, slot, new Date());
  const override = themeOverrideSource(preferences, slot);
  const [highlight, setHighlight] = useState<string>(() => current === "custom" ? "" : current);
  const [query, setQuery] = useState("");
  const search = query.trim().toLowerCase();
  const matches = THEME_CATALOG.filter(({ name, mood, category }) =>
    search.split(/\s+/u).every((part) => `${name} ${mood} ${category}`.toLowerCase().includes(part)),
  );
  const active = matches.find(({ id }) => id === highlight) ?? matches[0];

  useLayoutEffect(() => {
    if (!ready || !active) return;
    return previewColorTheme(root, active.id);
  }, [root, active, ready]);

  const commit = (id: NamedColorThemeId) => {
    if (!ready) return;
    onClose();
    void writeAppearancePatch(preferences, { colorTheme: id }, {
      apply: (stored) => {
        storeAppearancePreferences(stored);
        applyAppearancePreferences(stored, root);
      },
      persist: (stored) => update({ appearancePreferences: stored }),
      onError: (error) => logger.warn("[appearance] could not save the color theme", error),
    });
  };

  return (
    <CommandDialog
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      title="Switch color theme…"
      description="Move through the results to preview. Select a theme to save it."
      className={quickPickDialogClassName}
    >
      <Command
        label="Switch color theme"
        shouldFilter={false}
        loop
        value={active?.id ?? ""}
        onValueChange={setHighlight}
        className={quickPickCommandClassName}
      >
        <CommandInput
          value={query}
          onValueChange={setQuery}
          placeholder="Search themes…"
        />
        {!ready ? (
          <p role="status" className="px-3 pt-2 text-ui-xs text-foreground-subtle">
            {loading ? "Loading appearance settings…" : "Appearance settings are unavailable."}
          </p>
        ) : null}
        {override ? (
          <p className="px-3 pt-2 text-ui-xs text-foreground-subtle">
            {override} currently applies {current === "custom" ? preferences.customTheme?.name ?? "Custom" : colorThemeName(current)}.
          </p>
        ) : null}
        <CommandList className={quickPickListClassName}>
          <CommandEmpty>No matching themes.</CommandEmpty>
          {matches.map(({ id, name, mood }) => (
            <CommandItem key={id} value={id} disabled={!ready} className={quickPickItemClassName} onSelect={() => commit(id)}>
              <ThemeSwatches id={id} appearance={appearance} />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{name}</span>
                <span className="block truncate text-ui-xs text-foreground-subtle">{mood}</span>
              </span>
              {current === id ? <Check aria-label="Current theme" className="size-4 text-brand" /> : null}
            </CommandItem>
          ))}
        </CommandList>
        <div className="flex items-center justify-between border-t border-border px-3 py-2 text-ui-xs text-foreground-subtle">
          <span>↑ ↓ Preview</span>
          <span>Enter Apply · Esc Close</span>
        </div>
      </Command>
    </CommandDialog>
  );
}
