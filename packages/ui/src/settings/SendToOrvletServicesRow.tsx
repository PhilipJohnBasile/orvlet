// Settings → General → Send to Orvlet in the Services menu (specs/dock-file-drop.md): off by
// default; on installs Send Files / Send Text to Orvlet in ~/Library/Services, off removes them.
import { Switch } from "@/components/ui/switch.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { SelectedTextAiActionsEditor } from "@/settings/SelectedTextAiActionsEditor.js";

export function SendToOrvletServicesRow() {
  const platform = useOptionalPlatform();
  const { settings, update } = useSettings();
  const enabled = settings?.sendToOrvletServices === true;
  const save = async (next: boolean) => {
    try {
      await update({ sendToOrvletServices: next });
      platform?.syncAppSettings?.({ sendToOrvletServices: next });
    } catch (error) {
      logger.warn("[settings] saving the Services setting failed", { error: String(error) });
    }
  };
  return (
    <>
      <SettingsRow
        label="Send to Orvlet in the Services menu"
        description="Adds Send Files and Send Text to Orvlet in the macOS Services menu, including saved AI text actions."
        control={
          <Switch
            checked={enabled}
            aria-label="Send to Orvlet in the Services menu"
            data-testid="settings-send-to-orvlet-services"
            onCheckedChange={(checked) => void save(checked)}
          />
        }
      />
      {enabled ? <SelectedTextAiActionsEditor /> : null}
    </>
  );
}
