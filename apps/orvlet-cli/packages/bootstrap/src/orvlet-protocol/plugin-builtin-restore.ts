import { orvletPluginsRestoreBuiltinParamsSchema, type OrvletPluginsRestoreBuiltinResult } from "@orvlet/shared";
import { restoreBuiltinPlugin as restoreBuiltinPluginCore } from "../plugins.js";
import { withPluginStorageLock } from "../lib/plugin-storage-lock.js";
import { parseParams, type OrvletProtocolAgentServerContext } from "./server-types.js";
import { resolvePluginStorageRoot } from "./plugin-marketplace-operations.js";

export async function restoreBuiltinPlugin(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletPluginsRestoreBuiltinResult> {
  const params = parseParams(orvletPluginsRestoreBuiltinParamsSchema, rawParams);
  const pluginStorageRoot = resolvePluginStorageRoot(params.workspace.workspacePath);
  const contentReview = await withPluginStorageLock(pluginStorageRoot, () =>
    restoreBuiltinPluginCore({
      logger: context.logger,
      pluginId: params.pluginId,
      reviewContent: params.reviewContent === true || !params.contentReviewId,
      contentReviewId: params.contentReviewId,
      reviewWorkspaceIdentity: params.workspace.workspaceIdentity,
      workingDirectory: params.workspace.workspacePath,
    }),
  );
  return {
    pluginId: params.pluginId,
    diagnostics: [],
    ...(contentReview ? { contentReview } : {}),
  };
}
