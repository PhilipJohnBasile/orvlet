// Records the user's accept, reject and edit decisions as taste signals (row 3091, specs/taste-profile.md).
// Only per-feature counts reach settings; the analysed text is dropped. Fire-and-forget: a failure never blocks the action.
import { useCallback } from "react";
import { learnFromTasteSignal, type TasteSignal } from "@orvlet/shared";
import { useOptionalServices } from "@/hooks/useServices.js";
import { useOptionalSettingsUpdate } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";

export function useRecordTasteSignal(): (signal: TasteSignal) => void {
  const settingService = useOptionalServices()?.settingService;
  const update = useOptionalSettingsUpdate();
  return useCallback(
    (signal) => {
      if (!settingService) return;
      void (async () => {
        // Read the Host profile; concurrent get/update operations are not an atomic count transition.
        const current = (await settingService.get()).tasteProfile;
        if (current?.paused) return;
        const next = learnFromTasteSignal(current, signal, new Date());
        if (next === current) return;
        await update({ tasteProfile: next });
      })().catch((error: unknown) => logger.warn("[taste] could not record a signal", { error: error instanceof Error ? error.message : String(error) }));
    },
    [settingService, update],
  );
}
