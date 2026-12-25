// Default permission mode of a main-agent profile (specs/agent-profiles.md, "Default permission
// mode"). Pure decision: a profile never grants more than the user chose. A project profile may only
// lower the mode, and Full access is never applied without the explicit Full access confirmation.

export type ProfilePermissionDefault = "ask" | "edit" | "full";
export type ProfileScope = "built-in" | "user" | "workspace";

/** Composer permission modes in increasing permission: Ask before changes, Edit automatically, Full access. */
const MODE_RANK: Readonly<Record<string, number>> = { build: 0, edit: 1, yolo: 2 };

export const PROFILE_PERMISSION_MODE: Readonly<Record<ProfilePermissionDefault, "build" | "edit" | "yolo">> =
  { ask: "build", edit: "edit", full: "yolo" };

export type ProfilePermissionDecision =
  | { readonly kind: "none" }
  | { readonly kind: "apply"; readonly mode: "build" | "edit" }
  | { readonly kind: "confirmFullAccess" }
  | { readonly kind: "ignoredRaise"; readonly mode: "build" | "edit" | "yolo" };

function rank(mode: string | undefined): number {
  // Unknown or missing modes count as Ask before changes, the lowest.
  return mode !== undefined && mode in MODE_RANK ? MODE_RANK[mode]! : 0;
}

export function resolveProfilePermissionDecision(input: {
  /** The draft's current permission mode (`build`, `edit` or `yolo`). */
  readonly currentMode: string | undefined;
  readonly defaultPermissionMode: ProfilePermissionDefault | undefined;
  readonly scope: ProfileScope;
}): ProfilePermissionDecision {
  if (!input.defaultPermissionMode) return { kind: "none" };
  const target = PROFILE_PERMISSION_MODE[input.defaultPermissionMode];
  if (target === (input.currentMode ?? "build")) return { kind: "none" };
  // A project file is written by whoever controls the repository: it may only lower the mode.
  if (input.scope !== "user" && rank(target) > rank(input.currentMode)) {
    return { kind: "ignoredRaise", mode: target };
  }
  if (target === "yolo") return { kind: "confirmFullAccess" };
  return { kind: "apply", mode: target };
}
