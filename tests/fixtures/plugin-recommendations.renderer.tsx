import React from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { PluginStorePage } from "../../packages/ui/src/settings/PluginStorePage.js";
import { ServiceProvider } from "../../packages/ui/src/hooks/useServices.js";
import { OrvletIntlProvider } from "../../packages/ui/src/i18n/IntlProvider.js";
import { TabStoreProvider } from "../../packages/ui/src/store/TabStoreProvider.js";
import { TooltipProvider } from "../../packages/ui/src/components/ui/tooltip.js";

declare global {
  interface Window {
    pluginFixture: { workspace: string; call(method: string, input: unknown): Promise<unknown> };
  }
}
const invoke = (method: string) => (input: unknown) => window.pluginFixture.call(method, input);
const services = {
  pluginManagementService: {
    listPlugins: invoke("list"),
    getPluginsOverview: invoke("overview"),
    describePlugin: invoke("describe"),
    removePluginMarketplace: invoke("remove"),
    installPlugin: invoke("install"),
  },
  clientConfigService: { getSnapshot: async () => ({ pluginStoreOrder: null }) },
  orvletSessionService: {},
  skillsService: {},
} as unknown as IServiceAccessor;
createRoot(document.getElementById("root")!).render(
  <OrvletIntlProvider>
    <ServiceProvider services={services}>
      <TabStoreProvider>
        <TooltipProvider>
          <main>
            <h1>Orvlet Plugins · isolated local source acceptance</h1>
            <PluginStorePage
              workspacePath={window.pluginFixture.workspace}
              onManageInstalled={() => {}}
            />
          </main>
        </TooltipProvider>
      </TabStoreProvider>
    </ServiceProvider>
  </OrvletIntlProvider>,
);
