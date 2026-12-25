// Choosing a permission profile for the new-task draft (specs/permission-profiles.md, "Composer").
// Pure decision: a profile that allows more than the project's settings, or asks for Full access,
// needs the explicit confirmation; anything else applies at once.

import type { CommandSandboxPolicy, PermissionProfile } from "@orvlet/shared/command-sandbox";
import { permissionProfilePolicy, permissionProfileWidening } from "@orvlet/shared/permission-profiles";
import { resolveProfilePermissionDecision } from "@/v4/composer/profilePermission.js";

export type PermissionProfileChoiceDecision =
  | { readonly kind: "apply"; readonly mode?: "build" | "edit" }
  | {
      readonly kind: "confirm";
      /** The profile asks for Full access (title "Use Full access for this task?"). */
      readonly fullAccess: boolean;
      /** What the profile allows beyond the project's settings, in plain English. */
      readonly widening: readonly string[];
      /** The composer mode to switch to after confirming, if any. */
      readonly mode?: "build" | "edit" | "yolo";
    };

export function resolvePermissionProfileChoice(input: {
  readonly id: string;
  readonly profile: PermissionProfile;
  /** The project's effective command sandbox policy. */
  readonly projectPolicy: CommandSandboxPolicy;
  /** The draft's permission mode (`build`, `edit` or `yolo`). */
  readonly currentMode: string | undefined;
}): PermissionProfileChoiceDecision {
  const widening = permissionProfileWidening(input.projectPolicy, permissionProfilePolicy(input.id, input.profile));
  // Permission profiles live only in the user's own settings file, so their approval mode follows the
  // rules of a user agent profile: Ask and Edit apply, Full access only through confirmation.
  const modeDecision = resolveProfilePermissionDecision({
    currentMode: input.currentMode,
    defaultPermissionMode: input.profile.approvalMode,
    scope: "user",
  });
  const fullAccess = modeDecision.kind === "confirmFullAccess";
  const mode = fullAccess ? ("yolo" as const) : modeDecision.kind === "apply" ? modeDecision.mode : undefined;
  if (widening.length > 0 || fullAccess) {
    return { kind: "confirm", fullAccess, widening, ...(mode ? { mode } : {}) };
  }
  return mode && mode !== "yolo" ? { kind: "apply", mode } : { kind: "apply" };
}
