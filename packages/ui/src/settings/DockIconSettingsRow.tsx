// Settings → General → Dock icon (specs/dock-icon-customization.md): pick a recolored Orvlet icon or
// a custom image; Main applies it to the Dock at once and at every start. macOS desktop only.
import { useState } from "react";
import { DOCK_ICON_LABELS, DOCK_ICON_PALETTES, DOCK_ICON_STYLES, isDockIconStyle, type DockIconStyle } from "@orvlet/shared/dock-icon";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

export const TID_DOCK_ICON_SELECT = "settings-dock-icon";
export const TID_DOCK_ICON_CHOOSE = "settings-dock-icon-choose";

function swatch(style: DockIconStyle): string | null {
  if (style === "default") return "#0c0d10";
  if (style === "custom") return null;
  const [r, g, b] = DOCK_ICON_PALETTES[style].tile;
  return `rgb(${r}, ${g}, ${b})`;
}

export function DockIconSettingsRow() {
  const platform = useOptionalPlatform();
  const { settings, update } = useSettings();
  const current: DockIconStyle = isDockIconStyle(settings?.dockIcon) ? settings.dockIcon : "default";
  const [problem, setProblem] = useState<string | null>(null);

  const save = async (style: DockIconStyle) => {
    setProblem(null);
    try {
      await update({ dockIcon: style });
      platform?.syncAppSettings?.({ dockIcon: style });
    } catch (error) {
      logger.warn("[settings] saving the Dock icon failed", { error: String(error) });
      setProblem("The Dock icon could not be saved.");
    }
  };

  const chooseImage = async () => {
    if (!platform?.chooseCustomDockIcon) return;
    setProblem(null);
    const result = await platform.chooseCustomDockIcon().catch(() => ({ ok: false as const, problem: "The image could not be used." }));
    if (!result.ok) {
      if (result.problem !== "cancelled") setProblem(result.problem);
      return;
    }
    await save("custom");
  };

  const onValueChange = (value: string) => {
    if (!isDockIconStyle(value)) return;
    if (value === "custom") {
      void chooseImage();
      return;
    }
    void save(value);
  };

  return (
    <SettingsRow
      label="Dock icon"
      description={
        problem ?? "The Orvlet icon in the Dock while Orvlet runs. The app icon in Finder does not change."
      }
      control={
        <div className="flex flex-col items-end gap-2">
          <Select value={current} onValueChange={onValueChange}>
            <SelectTrigger size="lg" aria-label="Dock icon" className="w-56 min-w-0 justify-between" data-testid={TID_DOCK_ICON_SELECT}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {DOCK_ICON_STYLES.map((style) => {
                const color = swatch(style);
                return (
                  <SelectItem key={style} value={style}>
                    <span className="flex items-center gap-2">
                      {color ? (
                        <span
                          aria-hidden
                          className="inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-black/25 shadow-2xs ring-1 ring-inset ring-white/15 dark:border-white/35 dark:ring-white/20"
                          style={{ background: color }}
                        >
                          <span className="size-1.5 rounded-[1.5px] bg-white/85" />
                        </span>
                      ) : null}
                      {style === "custom" ? "Custom image…" : DOCK_ICON_LABELS[style]}
                    </span>
                  </SelectItem>
                );
              })}
            </SelectContent>
          </Select>
          {current === "custom" ? (
            <Button type="button" variant="outline" size="sm" data-testid={TID_DOCK_ICON_CHOOSE} onClick={() => void chooseImage()}>
              Choose another image…
            </Button>
          ) : null}
        </div>
      }
    />
  );
}
