/**
 * `/welcome` (specs/onboarding.md, "Welcome wizard", row 3197): reopens the welcome wizard at
 * any time. The composer catalog and its test use this one command definition, so the tested
 * path is the slash command the app actually registers.
 */
import type { AppSlashCommand } from "@/slashCommandHelpers.js";

export type OnboardingDialogEntry = "migration" | "runtime" | "welcome-wizard" | "model";

export function createWelcomeSlashCommand(
  requestOnboardingDialog: (entry?: OnboardingDialogEntry) => void,
): AppSlashCommand {
  return {
    value: "welcome",
    description: "Open the welcome wizard again",
    keywords: ["welcome", "onboarding", "setup", "start", "import", "projects", "agents"],
    run: () => requestOnboardingDialog("welcome-wizard"),
  };
}
