import { useCallback } from "react";
import type { IServiceAccessor } from "@orvlet/services";
import { logger } from "@/logger.js";

type RootProviderStateServices = Pick<IServiceAccessor, "providerSettingsService">;

async function refreshRootProviderState(services: RootProviderStateServices): Promise<void> {
  try {
    // Provider runtime refreshes Config, Account Source and Registry together; Root no longer keeps the stale snapshot.
    await services.providerSettingsService.refresh("root-provider-state-refresh");
  } catch (error) {
    logger.error("[Root] refresh Provider Runtime failed:", error);
  }
}

export function useRootProviderStateRefresh(services: IServiceAccessor) {
  return useCallback(() => refreshRootProviderState(services), [services.providerSettingsService]);
}
