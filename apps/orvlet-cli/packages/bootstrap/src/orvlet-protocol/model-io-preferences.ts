import { orvletWorkspaceUpdateModelIoPreferencesParamsSchema } from "@orvlet/shared";
import { parseParams, type OrvletProtocolAgentServerContext } from "./server-types.js";

/**
 * The ModelIO write strategy is an App-wide preference, but each resident session holds an independent adapter.
 * So the protocol layer caches the preference for future sessions while immediately updating the current session, avoiding a split between new and old tasks.
 */
export async function updateModelIoPreferences(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
) {
  const params = parseParams(orvletWorkspaceUpdateModelIoPreferencesParamsSchema, rawParams);
  const enabled = params.preferences.fullRetentionEnabled;
  context.appRuntimePreferences.modelIoFullRetentionEnabled = enabled;

  let updatedSessionCount = 0;
  for (const record of context.sessions.values()) {
    if (!record.app.setModelIoFullRetentionEnabled) continue;
    record.app.setModelIoFullRetentionEnabled(enabled);
    updatedSessionCount += 1;
  }

  return {
    workspace: params.workspace,
    fullRetentionEnabled: enabled,
    updatedSessionCount,
  };
}
