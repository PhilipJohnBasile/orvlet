// Settings → General → Companion pet (specs/companion-pet-overlay.md): a small always-on-top pet
// that shows whether tasks are running or need you. Off by default. macOS desktop only.
import { useState } from "react";
import { COMPANION_PETS, COMPANION_PET_LABELS, isCompanionPet, type CompanionPet } from "@orvlet/shared/companion-pet";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Switch } from "@/components/ui/switch.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

export const TID_COMPANION_PET_SWITCH = "settings-companion-pet";

export function CompanionPetSettingsRows() {
  const platform = useOptionalPlatform();
  const { settings, update } = useSettings();
  const enabled = settings?.companionPetEnabled === true;
  const pet: CompanionPet = isCompanionPet(settings?.companionPet) ? settings.companionPet : "orb";
  const [problem, setProblem] = useState<string | null>(null);

  const save = async (patch: { companionPetEnabled?: boolean; companionPet?: CompanionPet }) => {
    setProblem(null);
    try {
      await update(patch);
      platform?.syncAppSettings?.(patch);
    } catch (error) {
      logger.warn("[settings] saving the companion pet failed", { error: String(error) });
      setProblem("The companion pet setting could not be saved.");
    }
  };

  const chooseImage = async () => {
    if (!platform?.chooseCustomCompanionPet) return;
    const result = await platform
      .chooseCustomCompanionPet()
      .catch(() => ({ ok: false as const, problem: "The image could not be used." }));
    if (!result.ok) {
      if (result.problem !== "cancelled") setProblem(result.problem);
      return;
    }
    await save({ companionPet: "custom" });
  };

  return (
    <>
      <SettingsRow
        label="Companion pet"
        description={
          problem ??
          "A small pet in the corner of the screen that shows when tasks are running or need you. Click it to open that task."
        }
        control={
          <Switch
            checked={enabled}
            aria-label="Companion pet"
            data-testid={TID_COMPANION_PET_SWITCH}
            onCheckedChange={(checked) => void save({ companionPetEnabled: checked })}
          />
        }
      />
      {enabled ? (
        <SettingsRow
          label="Pet"
          control={
            <div className="flex flex-col items-end gap-2">
              <Select
                value={pet}
                onValueChange={(value) => {
                  if (!isCompanionPet(value)) return;
                  if (value === "custom") void chooseImage();
                  else void save({ companionPet: value });
                }}
              >
                <SelectTrigger size="lg" aria-label="Pet" className="w-48 min-w-0 justify-between" data-testid="settings-companion-pet-kind">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {COMPANION_PETS.map((option) => (
                    <SelectItem key={option} value={option}>
                      {option === "custom" ? "Custom image…" : COMPANION_PET_LABELS[option]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {pet === "custom" ? (
                <Button type="button" variant="outline" size="sm" onClick={() => void chooseImage()}>
                  Choose another image…
                </Button>
              ) : null}
            </div>
          }
        />
      ) : null}
    </>
  );
}
