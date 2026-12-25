// Settings → General → Quick-quote toolbar (specs/quick-quote-toolbar.md, row 2675): one switch per
// Orvlet surface whose text selection shows Quote / Translate / Ask. Selecting the text also copies it.
import { normalizeQuickQuoteSurfaces, QUICK_QUOTE_SURFACES, type QuickQuoteSurface } from "@orvlet/shared";
import { Switch } from "@/components/ui/switch.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

const SURFACE_LABELS: Record<QuickQuoteSurface, string> = {
  conversation: "Chat",
  files: "Files",
  artifacts: "Artifacts",
};

const SURFACE_DESCRIPTIONS: Record<QuickQuoteSurface, string> = {
  conversation: "Offers Quote, Translate, and Ask in a side chat.",
  files: "Offers Quote in task, Translate, and Ask from file previews.",
  artifacts: "Offers Quote in task, Translate, and Ask from rendered artifacts.",
};

export function QuickQuoteSettingsRow() {
  const platform = useOptionalPlatform();
  const { settings, update } = useSettings();
  const surfaces = normalizeQuickQuoteSurfaces(settings?.quickQuoteSurfaces);
  const save = async (next: QuickQuoteSurface[]) => {
    try {
      await update({ quickQuoteSurfaces: next });
      platform?.syncAppSettings?.({ quickQuoteSurfaces: next });
    } catch (error) {
      logger.warn("[settings] saving the quick-quote surfaces failed", { error: String(error) });
    }
  };
  return (
    <>
      {QUICK_QUOTE_SURFACES.map((surface) => {
        const checked = surfaces.includes(surface);
        return (
          <SettingsRow
            key={surface}
            label={SURFACE_LABELS[surface]}
            description={SURFACE_DESCRIPTIONS[surface]}
            control={
              <Switch
                checked={checked}
                aria-label={`Quick-quote toolbar in ${SURFACE_LABELS[surface]}`}
                data-testid={`settings-quick-quote-${surface}`}
                onCheckedChange={(next) => {
                  const chosen = new Set(surfaces);
                  if (next) chosen.add(surface);
                  else chosen.delete(surface);
                  void save(normalizeQuickQuoteSurfaces([...chosen]));
                }}
              />
            }
          />
        );
      })}
    </>
  );
}
