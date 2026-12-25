/** Local API limits the engine applies while it runs: image resolution (row 2637) and overflow compaction (row 2638). */
import { useState } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { ENGINE_IMAGE_PIXEL_CHOICES, imagePixelChoiceValue } from "./engineImagePixelChoices.js";
import { EngineBackgroundResponseRetention } from "./EngineBackgroundResponseRetention.js";

export function EngineLocalApiLimits() {
  const { settings, update } = useSettings();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (patch: { orvletEngineImageMaxPixels: number } | { orvletEngineApiCompaction: boolean }) => {
    setSaving(true);
    setError(null);
    try { await update(patch); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Could not save the setting."); }
    finally { setSaving(false); }
  };
  return (
    <div className="border-t border-border" data-testid="engine-local-api-limits">
      <SettingsRow
        label="Maximum image resolution"
        description="Images sent to a vision model are scaled down to at most this many pixels. A change applies to the next request while the engine runs; more pixels mean more image tokens."
        control={
          <Select
            value={imagePixelChoiceValue(settings?.orvletEngineImageMaxPixels)}
            disabled={saving}
            onValueChange={(value) => {
              const pixels = Number(value);
              if (ENGINE_IMAGE_PIXEL_CHOICES.some((item) => item.pixels === pixels)) void save({ orvletEngineImageMaxPixels: pixels });
            }}
          >
            <SelectTrigger size="default" aria-label="Maximum image resolution" data-testid="engine-image-max-pixels" className="w-64 min-w-0 justify-between">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {ENGINE_IMAGE_PIXEL_CHOICES.map((item) => (
                <SelectItem key={item.pixels} value={String(item.pixels)}>{item.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
        detail={error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : undefined}
      />
      <SwitchRow
        label="Compact and retry on context overflow"
        description="When a request to the local API does not fit the model's context, older turns are folded into a short memory note, the client is sent progress, and the request is retried instead of failing. Applies the next time the engine starts."
        checked={settings?.orvletEngineApiCompaction === true}
        disabled={saving}
        testId="engine-api-compaction"
        onChange={(value) => save({ orvletEngineApiCompaction: value })}
      />
      <EngineBackgroundResponseRetention />
    </div>
  );
}
