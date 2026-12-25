import { useEffect, useMemo, useRef } from "react";
import type { IClientConfigService } from "@orvlet/services";
import {
  useDynamicWorkflowAvailabilityStore,
  type DynamicWorkflowAvailabilitySnapshot,
} from "@/store/dynamicWorkflowAvailabilityStore.js";

/**
 * Read the dynamic workflow gray-release switch.
 * Read-only, no request is triggered: only the Root loader is responsible. Consumers (automation pages, the run panel may live
 * inside a workspace-level ServiceProvider, accessors on a remote Host) each fetch their own app-level value.
 */
export function useDynamicWorkflowAvailability(): DynamicWorkflowAvailabilitySnapshot {
  // Field-by-field subscription: returning a new object from the selector every time makes useSyncExternalStore treat it as a change.
  const status = useDynamicWorkflowAvailabilityStore((state) => state.status);
  const enabled = useDynamicWorkflowAvailabilityStore((state) => state.enabled);
  const config = useDynamicWorkflowAvailabilityStore((state) => state.config);
  return useMemo(() => ({ status, enabled, config }), [config, enabled, status]);
}

/**
 * App-level loader, mounted once on the Root. A new service (the `/remote` workspace bridge) is
 * loaded through the store's once-per-service rule; a change of `settingEnabled` (the "Allow dynamic
 * workflows" setting) re-reads the Host's resolved mode.
 */
export function useDynamicWorkflowAvailabilityLoader(
  service: IClientConfigService,
  settingEnabled?: boolean,
): void {
  const ensureLoaded = useDynamicWorkflowAvailabilityStore((state) => state.ensureLoaded);
  const refresh = useDynamicWorkflowAvailabilityStore((state) => state.refresh);
  useEffect(() => {
    void ensureLoaded(service);
  }, [ensureLoaded, service]);
  const lastSettingRef = useRef(settingEnabled);
  useEffect(() => {
    if (lastSettingRef.current === settingEnabled) return;
    lastSettingRef.current = settingEnabled;
    void refresh(service);
  }, [refresh, service, settingEnabled]);
}
