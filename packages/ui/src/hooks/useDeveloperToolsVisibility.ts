import { useEffect, useState } from "react";
import {
  DEVELOPER_TOOLS_STORAGE_KEYS,
  readDeveloperToolsEnabled,
} from "@/lib/developerToolsPreference.js";

/**
 * Whether Developer tools are switched on (a local-storage preference set from the console or by
 * acceptance fixtures; no settings page writes it). There is no timer: the value is re-read when
 * another window writes it (`storage`), when this window gains focus or becomes visible, and on each
 * pointer press (two local-storage reads; an unchanged value does not re-render). The press covers a
 * write made in this same window, where `storage` does not fire, before the user opens the menu that
 * lists Developer tools.
 */
export function useDeveloperToolsVisibility(): boolean {
  const [enabled, setEnabled] = useState(readDeveloperToolsEnabled);

  useEffect(() => {
    const refresh = () => {
      setEnabled(readDeveloperToolsEnabled());
    };
    const handleStorage = (event: StorageEvent) => {
      if (
        event.key === null ||
        DEVELOPER_TOOLS_STORAGE_KEYS.includes(
          event.key as (typeof DEVELOPER_TOOLS_STORAGE_KEYS)[number],
        )
      ) {
        refresh();
      }
    };
    const handleVisibility = () => {
      if (document.visibilityState !== "hidden") refresh();
    };

    window.addEventListener("storage", handleStorage);
    window.addEventListener("focus", refresh);
    window.addEventListener("pointerdown", refresh, { capture: true, passive: true });
    document.addEventListener("visibilitychange", handleVisibility);
    refresh();

    return () => {
      window.removeEventListener("storage", handleStorage);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("pointerdown", refresh, { capture: true });
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, []);

  return enabled;
}
