import { useState } from "react";
import type { OrvletEngineStatus, OrvletVisionResidencyMode } from "@orvlet/shared";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

const residencyChoices = {
  autoTightFit: "Automatic",
  onDemand: "On demand",
  alwaysResident: "Always resident",
} satisfies Record<OrvletVisionResidencyMode, string>;

export function EngineRuntimePolicyRows({ status, disabled, onError }: {
  status?: OrvletEngineStatus;
  disabled: boolean;
  onError: (message: string) => void;
}) {
  const { settings, update } = useSettings();
  const [saving, setSaving] = useState(false);
  const chip = status?.chip;
  const eligible = !chip?.simulated && /^m[5-9]\d*$/u.test(chip?.family ?? "")
    && chip?.hardwareCapabilities?.supportsMetal4 === true;
  const w4a8Enabled = settings?.orvletEngineW4a8Prefill === true;

  const save = async (patch: Parameters<typeof update>[0]) => {
    setSaving(true);
    try { await update(patch); }
    catch (error) { onError(error instanceof Error ? error.message : "Could not save the engine default."); }
    finally { setSaving(false); }
  };

  return (
    <>
      <SwitchRow label="W4A8 prefill"
        description={eligible
          ? "Opt in for the next eligible model load. The Engine checks logit differences before enabling W4A8."
          : "Requires Apple M5 or newer with Metal 4 tensor support. Start the Engine to check this Mac."}
        checked={w4a8Enabled} disabled={!settings || disabled || saving || (!eligible && !w4a8Enabled)}
        onChange={(checked) => save({ orvletEngineW4a8Prefill: checked })} />
      <SettingsRow label="Vision encoder residency"
        description="Automatic loads vision on demand when memory is tight. On demand mounts the encoder for image turns and evicts it when idle."
        control={
          <Select value={settings?.orvletEngineVisionResidency ?? "autoTightFit"}
            disabled={!settings || disabled || saving}
            onValueChange={(value) => void save({ orvletEngineVisionResidency: value as OrvletVisionResidencyMode })}>
            <SelectTrigger aria-label="Vision encoder residency" className="w-40"><SelectValue /></SelectTrigger>
            <SelectContent>{Object.entries(residencyChoices).map(([value, label]) =>
              <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent>
          </Select>
        } />
    </>
  );
}
