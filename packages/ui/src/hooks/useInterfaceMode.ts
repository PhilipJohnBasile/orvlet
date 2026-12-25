import { useOrvletStoreWithDefault } from "@/store/StoreProvider.js";

export function useIsOfficeMode(): boolean {
  return useOrvletStoreWithDefault((state) => state.interfaceMode === "office", false);
}
