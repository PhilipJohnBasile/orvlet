// v4 workspace-config only carries workspace presentation; model candidates and preferences are targeted at Host.
// ModelSelectionView is provided; no more live Session settings. Instead, create a second model directory.
import { getOrvletAgentModeSelectOptions, normalizeAvailableOrvletMode } from "@orvlet/shared";
import type { OrvletSessionSettingsState, OrvletSlashCommand } from "@orvlet/shared";
import type { WorkspaceConfigState } from "@orvlet/shared/orvlet-protocol-v4";
import { mapSessionSettings } from "./mapper.js";
import { listProtocolSlashCommands } from "./slash-commands.js";
import type { OrvletProtocolAgentServerContext } from "./server-types.js";

/** Session settings for Projects, not a model workspace mode or slash commands. */
function toV4WorkspaceConfigState(
  settings: OrvletSessionSettingsState,
  slashCommands: readonly OrvletSlashCommand[],
): WorkspaceConfigState {
  return {
    configOptions: [
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: normalizeAvailableOrvletMode(settings.mode.current),
        options: getOrvletAgentModeSelectOptions(),
      },
    ],
    slashCommands: slashCommands.map((command) => ({
      name: command.name,
      description: command.description,
      ...(command.inputHint !== undefined ? { inputHint: command.inputHint } : {}),
      ...(command.source !== undefined ? { source: command.source } : {}),
    })),
  };
}

/**
 * Session-time seeds: just the live-session route (mapSessionSettings is read directly in the host app).
 * Intentionally not built for the temporary app—when the host preheats to read the first workspace presentation there will be no active session,
 * creates a temporary app and closes the MCP tracking protocol channel (see the note in desktop warmUpOrvletAgent).
 * Returns null when no session is booked (empty directory seeds; model selection directory is supplied by the Host's own process Registry View
 * supply); this session protocol only appears for the live session. Release the task-level configuration.
 */
export async function buildLiveWorkspaceConfigStateV4(
  context: OrvletProtocolAgentServerContext,
  workspaceId: string,
): Promise<WorkspaceConfigState | null> {
  const record = Array.from(context.sessions.values()).find(
    (candidate) => candidate.workspace.workspaceKey === workspaceId,
  );
  if (!record) return null;
  const settings = await mapSessionSettings(record.app);
  const slashCommands = await listProtocolSlashCommands({
    // The gray door is Host-judged workspace-level facts; the directory is equipped with a read process cache.
    dynamicWorkflowEnabled: context.appRuntimePreferences.dynamicWorkflowEnabled,
    env: context.deps.env,
    logger: context.logger,
    workingDirectory: record.workspace.workspacePath,
  });
  return toV4WorkspaceConfigState(settings, slashCommands);
}
