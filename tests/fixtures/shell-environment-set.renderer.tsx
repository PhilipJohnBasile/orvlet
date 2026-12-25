import React from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
import { ServiceProvider } from "../../packages/ui/src/hooks/useServices.js";
import { PlatformProvider } from "../../packages/ui/src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../../packages/ui/src/i18n/IntlProvider.js";
import { TabStoreProvider } from "../../packages/ui/src/store/TabStoreProvider.js";
import { TooltipProvider } from "../../packages/ui/src/components/ui/tooltip.js";
import { CommandSandboxSection } from "../../packages/ui/src/settings/CommandSandboxSection.js";
import { ConfirmDialogHost } from "../../packages/ui/src/ConfirmDialog.js";

declare global {
  interface Window {
    policyFixture: { workspace: string; call(method: string, input?: unknown): Promise<unknown> };
  }
}
const services = {
  systemService: {
    getCommandSandboxSettings: (input: unknown) => window.policyFixture.call("getSandbox", input),
    setCommandSandboxSettings: (input: unknown) => window.policyFixture.call("setSandbox", input),
  },
  orvletAgentService: {
    getProjectPermissionRules: async () => ({
      digest: "fixture",
      rules: { allow: [], ask: [], deny: [] },
    }),
  },
} as unknown as IServiceAccessor;
createRoot(document.getElementById("root")!).render(
  <OrvletIntlProvider>
    <ServiceProvider services={services}>
      <PlatformProvider platform={{} as IPlatformService}>
        <TabStoreProvider>
          <TooltipProvider>
            <main>
              <h1>Shell environment · Settings to real processes</h1>
              <CommandSandboxSection
                workspacePath={window.policyFixture.workspace}
                workspaceLabel="Environment fixture"
              />
              <ConfirmDialogHost />
            </main>
          </TooltipProvider>
        </TabStoreProvider>
      </PlatformProvider>
    </ServiceProvider>
  </OrvletIntlProvider>,
);
