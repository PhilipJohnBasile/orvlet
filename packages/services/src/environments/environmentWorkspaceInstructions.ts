// Project environment contribution to the workspace instructions hook (specs/project-environments.md).
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import type { WorkspaceInstructionContributor } from "#src/workspace-instructions/workspaceInstructions.js";
import type { IEnvironmentService } from "./environment.js";

export const ENVIRONMENT_WORKSPACE_INSTRUCTION_CONTRIBUTOR_ID = "project-environment";

/** Contributes the auto-verify dev-server hint for local projects; remote workspaces get nothing. */
export function createEnvironmentWorkspaceInstructionContributor(
  environments: Pick<IEnvironmentService, "getAgentContextHint">,
): WorkspaceInstructionContributor {
  return {
    id: ENVIRONMENT_WORKSPACE_INSTRUCTION_CONTRIBUTOR_ID,
    title: "Project environment",
    async contribute(scope) {
      if (scope.remoteSessionId) return undefined;
      const identity = scope.workspaceIdentity?.trim();
      if (identity && (identity.startsWith("remote:") || isRemoteWorkspaceIdentity(identity))) {
        return undefined;
      }
      return await environments.getAgentContextHint({
        workspacePath: scope.workspacePath,
        ...(identity ? { workspaceIdentity: identity } : {}),
      });
    },
  };
}
