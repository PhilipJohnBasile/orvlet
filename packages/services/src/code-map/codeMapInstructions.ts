// The workspace-instructions sentence about the code map (specs/code-map.md, "CodeMap tool"): one
// line for a local project that has a built map; it names the tool's actions and no file content.
import type { WorkspaceInstructionContributor } from "#src/workspace-instructions/workspaceInstructions.js";
import type { CodeMapServiceImpl } from "./codeMapService.js";

export const CODE_MAP_CONTRIBUTOR_ID = "code-map";

/** Adds one sentence about the CodeMap tool for local projects with a built code map. */
export function createCodeMapWorkspaceInstructionContributor(
  service: Pick<CodeMapServiceImpl, "composeForAgent">,
): WorkspaceInstructionContributor {
  return {
    id: CODE_MAP_CONTRIBUTOR_ID,
    title: "Code map",
    async contribute(scope) {
      if (scope.remoteSessionId) return undefined;
      const identity = scope.workspaceIdentity?.trim();
      return service.composeForAgent({ workspacePath: scope.workspacePath, ...(identity ? { workspaceIdentity: identity } : {}) });
    },
  };
}
