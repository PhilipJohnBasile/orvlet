import { orvletWorkspaceUpdateDynamicWorkflowPolicyParamsSchema } from "@orvlet/shared";
import { parseParams, type OrvletProtocolAgentServerContext } from "./server-types.js";
import { buildLiveWorkspaceConfigStateV4 } from "./v4-workspace-config.js";

/**
 * Dynamic workflow gate; the Host decides (specs/dynamic-workflows.md, "Availability"): the
 * environment override or the user's "Allow dynamic workflows" setting. The CLI only caches the
 * conclusion. `createRecord` is shared by legacy create/resume, v4 createSession and v4 cold recovery
 * and reads it uniformly, so the tool set follows the policy for new and reopened sessions; running
 * sessions keep theirs. The `/` catalog is workspace-level, so a change republishes it at once.
 */
export async function updateDynamicWorkflowPolicy(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
) {
  const params = parseParams(orvletWorkspaceUpdateDynamicWorkflowPolicyParamsSchema, rawParams);
  const changed = context.appRuntimePreferences.dynamicWorkflowEnabled !== params.enabled;
  context.appRuntimePreferences.dynamicWorkflowEnabled = params.enabled;
  if (changed) republishWorkspaceConfigs(context);
  return { workspace: params.workspace, enabled: params.enabled };
}

function republishWorkspaceConfigs(context: OrvletProtocolAgentServerContext): void {
  const gateway = context.v4Gateway;
  if (!gateway) return;
  const workspaceIds = new Set(
    Array.from(context.sessions.values(), (record) => record.workspace.workspaceKey),
  );
  for (const workspaceId of workspaceIds) {
    void buildLiveWorkspaceConfigStateV4(context, workspaceId)
      .then((state) => {
        if (state) gateway.publishWorkspaceConfig(workspaceId, state);
      })
      .catch((error: unknown) => {
        context.logger?.warn("dynamic workflow policy: workspace config republish failed", {
          workspaceId,
          errorMessage: error instanceof Error ? error.message : String(error),
        });
      });
  }
}
