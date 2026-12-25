import { useSyncExternalStore } from "react";
import { localFonts, type LocalFont } from "@/lib/localFonts.js";

const EMPTY: readonly LocalFont[] = [];
export function useLocalFonts(): readonly LocalFont[] {
  return useSyncExternalStore(localFonts.subscribe, localFonts.getSnapshot, () => EMPTY);
}
