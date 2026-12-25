// Shared providers for UI tests that render real components. The app root mounts every component
// inside PlatformProvider and ServiceProvider, and `useSettings` (hooks/useSettingService.ts)
// requires both. Tests that render a component directly use this harness instead of hand-wrapping
// each render, so a component that starts reading settings does not break unrelated test files.
// The settings service is a real in-memory get/update store; the hook logic runs unchanged.
import React, { useState, type ReactNode } from "react";
import type { IServiceAccessor } from "@orvlet/services";
import type { AppSettings, AppSettingsPatch, IPlatformService } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";

/**
 * Services carrying an in-memory setting service seeded with `initialSettings`, plus the two
 * collaborators `useSettings` touches on update. `overrides` replaces or adds the services the
 * component under test reads (for example a scripted terminalService).
 */
export function createTestSettingsServices(
  initialSettings: Partial<AppSettings> = {},
  overrides: Record<string, unknown> = {},
): IServiceAccessor {
  let current = { ...initialSettings } as AppSettings;
  return {
    settingService: {
      get: async () => current,
      update: async (patch: AppSettingsPatch) => {
        current = { ...current, ...patch } as AppSettings;
      },
    },
    broadcastService: { send: async () => undefined },
    orvletAgentService: { syncAppRuntimePreferences: async () => undefined },
    ...overrides,
  } as unknown as IServiceAccessor;
}

/** A platform with no optional capabilities; `useSettings` only reads optional platform members. */
export const emptyTestPlatform = {} as IPlatformService;

/** Mounts `children` inside the providers the app root provides for service and platform access. */
export function TestProviders({
  services,
  platform,
  children,
}: {
  services?: IServiceAccessor;
  platform?: IPlatformService;
  children: ReactNode;
}) {
  const [fallbackServices] = useState(createTestSettingsServices);
  return (
    <PlatformProvider platform={platform ?? emptyTestPlatform}>
      <ServiceProvider services={services ?? fallbackServices}>{children}</ServiceProvider>
    </PlatformProvider>
  );
}
