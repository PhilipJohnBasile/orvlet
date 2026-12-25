// Settings → Personalization (specs/personalization.md), contributed to every new session through the
// workspace instructions hook. Local settings only.
import { composePersonalizationInstructions, type AppSettings } from "@orvlet/shared";
import type { WorkspaceInstructionContributor } from "#src/workspace-instructions/workspaceInstructions.js";

export const PERSONALIZATION_CONTRIBUTOR_ID = "personalization";

export function createPersonalizationWorkspaceInstructionContributor(settings: {
  get(): Promise<Pick<AppSettings, "personalization">>;
}): WorkspaceInstructionContributor {
  return {
    id: PERSONALIZATION_CONTRIBUTOR_ID,
    title: "User preferences",
    async contribute() {
      return composePersonalizationInstructions((await settings.get()).personalization);
    },
  };
}
