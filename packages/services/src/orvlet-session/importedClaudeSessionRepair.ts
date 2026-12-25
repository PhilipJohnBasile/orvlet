import type { OrvletSessionStateSnapshot } from "@orvlet/shared";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import { repairImportedClaudeSessionSnapshot } from "#src/session/claude-native/importedClaudeHistoryRepair.js";
import type { IOrvletAgentService } from "#src/orvlet-agent/orvletAgent.js";
import type {
  OrvletSessionReadParams,
  OrvletSessionResumeParams,
} from "#src/orvlet-session/orvletSession.js";

const logger = createServiceLogger("orvlet-session-service");

export async function repairEmptyImportedClaudeSessionSnapshot(params: {
  agentService: IOrvletAgentService;
  snapshot: OrvletSessionStateSnapshot;
  target: OrvletSessionResumeParams | OrvletSessionReadParams;
}): Promise<OrvletSessionStateSnapshot> {
  const repaired = await repairImportedClaudeSessionSnapshot({
    snapshot: params.snapshot,
    target: {
      workspacePath: params.target.workspacePath,
      workspaceIdentity: params.target.workspaceIdentity,
      taskId: params.target.sessionId,
      ...("mcpServers" in params.target && params.target.mcpServers
        ? { mcpServers: params.target.mcpServers }
        : {}),
    },
    createSession: (input) => params.agentService.createSession(input),
    onRepair: (history) => {
      logger.warn(
        undefined,
        `[orvlet-session-service] Claude Introduction session Unusual history, according to ${history.source} filling back taskId=${params.target.sessionId}`,
      );
    },
  });
  return repaired ?? params.snapshot;
}
