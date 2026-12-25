// The window's answer to `shortcuts.matchOrigin` (specs/shortcuts-and-spotlight.md, "New task by Git remote"):
// which of this window's open local projects have a Git remote with the link's `host/owner/repo` key. Remote
// projects are never matched (their paths are not folders of this Mac). Only keys are compared and returned.
import { useEffect, useRef } from "react";
import { mcpBridgeError } from "@orvlet/shared";
import type { IGitService } from "@orvlet/services";
import type { AgentManagerProjectInput } from "@/agent-manager/agentManagerModel.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { workspaceKeyOf } from "@/mcp-bridge/mcpBridgeProjection.js";

const MATCH_TIMEOUT_MS = 8_000;

/** Pure: the workspace keys of the local projects whose remotes include the key. */
export async function matchProjectsByOrigin(
  projects: readonly AgentManagerProjectInput[],
  origin: string,
  gitService: Pick<IGitService, "getRemoteOrigins">,
): Promise<string[]> {
  const local = projects.filter((project) => !project.endpointKey && !project.workspaceIdentity?.trim() && !project.isNoProject);
  const matches = await Promise.all(
    local.map(async (project) => {
      const { origins } = await gitService.getRemoteOrigins({ workspacePath: project.workspacePath }).catch(() => ({ origins: [] }));
      return origins.some((entry) => entry.origin === origin) ? workspaceKeyOf(project) : null;
    }),
  );
  return [...new Set(matches.filter((key): key is string => key !== null))];
}

export function McpBridgeOriginMatch({
  origin,
  projects,
  respond,
}: {
  origin: string;
  projects: readonly AgentManagerProjectInput[];
  respond: (outcome: { ok: true; result: unknown } | { ok: false; error: ReturnType<typeof mcpBridgeError> }) => void;
}) {
  const gitService = useOptionalBaseWorkspaceServices()?.gitService ?? null;
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (!gitService) {
      respond({ ok: true, result: { workspaces: [] } });
      return;
    }
    const timer = setTimeout(
      () => respond({ ok: false, error: mcpBridgeError("unavailable", "Orvlet could not read the projects' Git remotes in time.") }),
      MATCH_TIMEOUT_MS,
    );
    void matchProjectsByOrigin(projects, origin, gitService)
      .then((workspaces) => respond({ ok: true, result: { workspaces } }))
      .catch((error: unknown) => {
        logger.warn("[mcp-bridge] matching projects by Git remote failed", { error: String(error) });
        respond({ ok: false, error: mcpBridgeError("unavailable", "Orvlet could not read the projects' Git remotes.") });
      })
      .finally(() => clearTimeout(timer));
    // One admission per request: later project changes never restart the read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return null;
}
