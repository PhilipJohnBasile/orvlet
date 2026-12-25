// Provider health actions for the Providers page, the chat banner and the interval scheduler (row 3200).
import { useCallback, useEffect, useRef } from "react";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useProviderSettingsView } from "@/hooks/useProviderSettingsView.js";
import { checkProviderHealth, checkProviders, healthTargets } from "@/lib/providerHealthRunner.js";
import type { ProviderHealthOrigin } from "@/lib/providerHealth.js";
import { logger } from "@/logger.js";
import { useProviderHealthStore } from "@/store/providerHealthStore.js";

export function useProviderHealth() {
  const { providerSettingsService } = useServices();
  const { settings } = useSettings();
  const snapshot = useProviderSettingsView();
  const providers = snapshot.state.status === "ready" ? snapshot.state.view.providers : null;
  const cloudChecks = settings?.providerHealthCloudChecks === true;
  const busy = useRef(false);
  const latest = useRef({ providers, cloudChecks, providerSettingsService });
  latest.current = { providers, cloudChecks, providerSettingsService };

  const checkAll = useCallback(async (origin: ProviderHealthOrigin) => {
    const { providers: list, cloudChecks: cloud, providerSettingsService: service } = latest.current;
    if (busy.current || !list) return 0;
    busy.current = true;
    const store = useProviderHealthStore.getState();
    store.setChecking(true);
    try {
      return await checkProviders({ service, targets: healthTargets(list), origin, cloudChecks: cloud, record: store.record });
    } catch (error) {
      logger.warn("[provider-health] check failed", error);
      return 0;
    } finally {
      busy.current = false;
      useProviderHealthStore.getState().setChecking(false);
    }
  }, []);

  const checkOne = useCallback(async (providerId: string, origin: ProviderHealthOrigin = "banner") => {
    const { providers: list, providerSettingsService: service } = latest.current;
    const target = list ? healthTargets(list).find((candidate) => candidate.providerId === providerId) : undefined;
    if (!target || !target.enabled) return;
    useProviderHealthStore.getState().record(await checkProviderHealth(service, target, origin));
  }, []);

  return { checkAll, checkOne };
}

/** One timer for the window: off unless the user chose an interval; cloud providers only on their own opt-in. */
export function useProviderHealthScheduler(): void {
  const { settings } = useSettings();
  const { checkAll } = useProviderHealth();
  const minutes = settings?.providerHealthIntervalMinutes ?? 0;
  useEffect(() => {
    if (!minutes) return;
    // `window.__orvletProviderHealthTickMs` is a test hook the page sets for itself; nothing sets it in the product.
    const override = typeof window !== "undefined" ? (window as unknown as { __orvletProviderHealthTickMs?: number }).__orvletProviderHealthTickMs : undefined;
    const timer = setInterval(() => void checkAll("interval"), typeof override === "number" && override >= 500 ? override : minutes * 60_000);
    return () => clearInterval(timer);
  }, [minutes, checkAll]);
}
