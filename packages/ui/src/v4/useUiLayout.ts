import { useSettings } from "@/hooks/useSettingService.js";
import { showsInContextEntries } from "@/v4/uiLayoutModel.js";

/** P6-3: always true; the stored legacy `uiLayout` is ignored. */
export function useIsNewLayout(): boolean {
  const { settings } = useSettings();
  return showsInContextEntries(settings?.uiLayout);
}
