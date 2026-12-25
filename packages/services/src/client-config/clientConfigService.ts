import { clientConfigReadOptionsSchema, type DynamicWorkflowClientConfig } from "@orvlet/shared";
import type { IClientConfigService } from "./clientConfig.js";
/** Bundled plugin order and the host-resolved workflow mode are authoritative. No network. */
export function createClientConfigService(dependencies: {
  resolveDynamicWorkflowConfig: () => Promise<DynamicWorkflowClientConfig>;
}): IClientConfigService {
  return {
    async getSnapshot(options = {}) {
      clientConfigReadOptionsSchema.parse(options);
      return {
        pluginStoreOrder: null,
        dynamicWorkflow: await dependencies.resolveDynamicWorkflowConfig(),
      };
    },
  };
}
