import { z } from "zod";
import type { DynamicWorkflowClientConfig } from "./dynamic-workflow-feature.js";
import type { PluginStoreOrder } from "./pluginStoreOrder.js";

/**
 * The renderer-visible slice of host client configuration: plugin store order and the host-resolved
 * dynamic-workflow mode. Account, provider and credential state is never part of this payload.
 */
export interface ClientConfigSnapshot {
  pluginStoreOrder: PluginStoreOrder | null;
  dynamicWorkflow: DynamicWorkflowClientConfig;
}

export const clientConfigReadOptionsSchema = z.object({
  forceRefresh: z.boolean().optional(),
});
export type ClientConfigReadOptions = z.infer<typeof clientConfigReadOptionsSchema>;

