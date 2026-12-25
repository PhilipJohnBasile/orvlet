// Test support: the services and platform that `useSettings` needs (project display names, app panels and similar hooks
// read settings through them). The fake settings service answers an empty settings object and ignores updates.
import React from "react";
import type { IServiceAccessor } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";

export const settingsTestServices = {
  settingService: { get: async () => ({}), update: async () => ({}) },
  broadcastService: { send: async () => {}, onMessage: () => ({ dispose() {} }) },
  orvletAgentService: {},
} as unknown as IServiceAccessor;

export function SettingsTestProviders({
  children,
  services = settingsTestServices,
  platform = {} as unknown as IPlatformService,
}: {
  children: React.ReactNode;
  services?: IServiceAccessor;
  platform?: IPlatformService;
}) {
  return (
    <ServiceProvider services={services}>
      <PlatformProvider platform={platform}>{children}</PlatformProvider>
    </ServiceProvider>
  );
}
