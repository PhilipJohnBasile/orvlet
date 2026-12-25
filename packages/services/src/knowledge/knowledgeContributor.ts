// Workspace-instructions contributor for knowledge collections (specs/knowledge-collections.md,
// "Telling the model what exists"): lists the indexed collections a local workspace can search.
import type { WorkspaceInstructionContributor } from "#src/workspace-instructions/workspaceInstructions.js";
import type { KnowledgeWorkspaceRef } from "@orvlet/shared";

export const KNOWLEDGE_CONTRIBUTOR_ID = "knowledge-collections";
export const KNOWLEDGE_CONTRIBUTOR_TITLE = "Knowledge collections";

/** Lists the visible indexed collections for the workspace instructions hook; remote scopes get nothing. */
export function createKnowledgeWorkspaceInstructionContributor(
  service: { composeForAgent(ref: KnowledgeWorkspaceRef): Promise<string | undefined> },
): WorkspaceInstructionContributor {
  return {
    id: KNOWLEDGE_CONTRIBUTOR_ID,
    title: KNOWLEDGE_CONTRIBUTOR_TITLE,
    async contribute(scope) {
      if (scope.remoteSessionId) return undefined;
      const identity = scope.workspaceIdentity?.trim();
      return service.composeForAgent({
        workspacePath: scope.workspacePath,
        ...(identity ? { workspaceIdentity: identity } : {}),
      });
    },
  };
}
