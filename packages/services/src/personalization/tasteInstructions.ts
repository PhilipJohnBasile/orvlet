// The learned coding-taste profile (row 3091, specs/taste-profile.md), contributed to every new session through the
// workspace instructions hook. Reads and records only local settings; the record of which preferences were applied to
// which session is what the Taste settings page shows as the profile's influence.
import { composeTasteInstructions, TASTE_MAX_APPLICATIONS, type AppSettings, type TasteInstructionSnapshot } from "@orvlet/shared";
import type { WorkspaceInstructionContributor } from "#src/workspace-instructions/workspaceInstructions.js";

export const TASTE_CONTRIBUTOR_ID = "taste-profile";

export function createTasteWorkspaceInstructionContributor(settings: {
  get(): Promise<Pick<AppSettings, "tasteProfile">>;
  update(patch: Partial<AppSettings>): Promise<unknown>;
}, now: () => Date = () => new Date(), onSnapshot?: (snapshot: TasteInstructionSnapshot) => void): WorkspaceInstructionContributor {
  return {
    id: TASTE_CONTRIBUTOR_ID,
    title: "Learned style preferences",
    async contribute(scope) {
      const profile = (await settings.get()).tasteProfile;
      const { text, fired } = composeTasteInstructions(profile);
      onSnapshot?.({ contributionText: text ?? "", preferences: fired.map(({ id, text: label }) => ({ id, text: label })) });
      if (!text) return null;
      const applications = [
        { at: now().toISOString(), sessionId: scope.sessionId, preferenceIds: fired.map((preference) => preference.id) },
        ...(profile?.applications ?? []).filter((entry) => entry.sessionId !== scope.sessionId),
      ].slice(0, TASTE_MAX_APPLICATIONS);
      // A failed record never blocks the session.
      await settings.update({ tasteProfile: { ...profile, applications } }).catch(() => undefined);
      return text;
    },
  };
}
