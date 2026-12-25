import { PERMISSION_FULL_ACCESS_OPTION_ID } from "@orvlet/shared/orvlet-protocol-v4";
import {
  WORKFLOW_ACTORS_FULL_ACCESS_PERMISSION_OPTION_ID,
  type OrvletPermissionOption,
} from "@orvlet/shared";

export {
  getPermissionRequestPreview,
  type PermissionRequestFileChange,
  type PermissionRequestPreview,
  type PermissionRequestScope,
} from "@orvlet/shared";

type PermissionOptionDisplayKind =
  | "allowOnce"
  | "allowAlways"
  | "rejectOnce"
  | "rejectAlways"
  | "custom";

const GENERIC_PERMISSION_OPTION_NAMES: Record<PermissionOptionDisplayKind, Set<string>> = {
  allowOnce: new Set(["allow", "allow once", "approve"]),
  allowAlways: new Set(["always allow", "allow always", "approve always"]),
  rejectOnce: new Set(["deny", "deny once", "reject", "reject once"]),
  rejectAlways: new Set(["always deny", "deny always", "always reject", "reject always"]),
  custom: new Set(),
};

function normalizeInlineText(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

/**
 * The note typed in the permission panel's text line that travels with the decision
 * (specs/app-ui-refresh-2026-10.md §9): with a refusal it is the reason, with an approval it is a
 * short note for the model. A workflow Refine line is its own feedback and never a note.
 */
export function resolvePermissionDecisionNote(input: {
  displayKind: PermissionOptionDisplayKind;
  draft: string;
  refineOption: boolean;
}): string | undefined {
  if (input.refineOption) return undefined;
  const isDecision =
    input.displayKind === "allowOnce" ||
    input.displayKind === "allowAlways" ||
    input.displayKind === "rejectOnce" ||
    input.displayKind === "rejectAlways";
  const note = input.draft.trim();
  return isDecision && note ? note : undefined;
}

export function getPermissionOptionDisplayKind(kind: string): PermissionOptionDisplayKind {
  const normalizedKind = kind.trim().toLowerCase();
  const isAllow = normalizedKind.includes("allow") || normalizedKind.includes("approve");
  const isReject = normalizedKind.includes("reject") || normalizedKind.includes("deny");
  const isAlways = normalizedKind.includes("always");

  if (isAllow && isAlways) {
    return "allowAlways";
  }

  if (isAllow) {
    return "allowOnce";
  }

  if (isReject && isAlways) {
    return "rejectAlways";
  }

  if (isReject) {
    return "rejectOnce";
  }

  return "custom";
}

export function shouldPreferPermissionOptionName(
  option: Pick<OrvletPermissionOption, "kind" | "name">,
): boolean {
  const normalizedName = normalizeInlineText(option.name).toLowerCase();
  if (normalizedName.length === 0) {
    return false;
  }

  const displayKind = getPermissionOptionDisplayKind(option.kind);
  if (displayKind === "custom") {
    return true;
  }

  return !GENERIC_PERMISSION_OPTION_NAMES[displayKind].has(normalizedName);
}

function getPermissionOptionSortPriority(kind: string): number {
  switch (getPermissionOptionDisplayKind(kind)) {
    case "allowOnce":
      return 0;
    case "allowAlways":
      return 1;
    case "rejectOnce":
      return 2;
    case "rejectAlways":
      return 3;
    default:
      return 4;
  }
}

/**
 * Options whose digit shortcut only highlights them. Full access switches the whole task out of
 * approvals, so a stray digit key (for example typed while the panel took focus) must never grant
 * it; the user confirms with Enter, the Confirm button or a second click.
 */
export function permissionOptionRequiresConfirmation(
  option: Pick<OrvletPermissionOption, "optionId">,
): boolean {
  return option.optionId === PERMISSION_FULL_ACCESS_OPTION_ID;
}

export function sortPermissionOptions(
  options: readonly OrvletPermissionOption[],
): OrvletPermissionOption[] {
  return options
    .map((option, index) => ({ option, index }))
    .sort((left, right) => {
      const priorityDelta =
        (left.option.optionId === PERMISSION_FULL_ACCESS_OPTION_ID
          ? 1.5
          : getPermissionOptionSortPriority(left.option.kind)) -
        (right.option.optionId === PERMISSION_FULL_ACCESS_OPTION_ID
          ? 1.5
          : getPermissionOptionSortPriority(right.option.kind));
      if (priorityDelta !== 0) {
        return priorityDelta;
      }

      return left.index - right.index;
    })
    .map(({ option }) => option);
}

/**
 * The permission panel shows Full access only behind "Other options…" (specs/tool-approvals.md).
 * `primary` keeps the sorted order and is numbered 1…n with digit shortcuts; `disclosed` holds
 * options that are shown unnumbered, without a digit shortcut, after the user expands the disclosure.
 */
export function partitionPermissionOptions(options: readonly OrvletPermissionOption[]): {
  primary: OrvletPermissionOption[];
  disclosed: OrvletPermissionOption[];
} {
  const primary: OrvletPermissionOption[] = [];
  const disclosed: OrvletPermissionOption[] = [];
  for (const option of sortPermissionOptions(options)) {
    // Never a choice of its own: the workflow confirmation shows it as a checkbox.
    if (isWorkflowActorsFullAccessOption(option)) continue;
    (permissionOptionRequiresConfirmation(option) ? disclosed : primary).push(option);
  }
  return { primary, disclosed };
}

/**
 * Full access for a workflow run's actors (specs/dynamic-workflows.md, "Permission mode"). It is
 * rendered as the unchecked "Let workflow agents act without asking" checkbox, never as a button.
 */
export function isWorkflowActorsFullAccessOption(option: OrvletPermissionOption): boolean {
  return option.optionId === WORKFLOW_ACTORS_FULL_ACCESS_PERMISSION_OPTION_ID;
}

/**
 * The option a workflow confirmation sends: the one-time allow (**Run**) becomes the actors' Full
 * access option only when the request offered it and the user ticked the checkbox. Every other
 * choice, and every shortcut, is sent unchanged.
 */
export function resolveWorkflowRunOption(input: {
  option: OrvletPermissionOption;
  options: readonly OrvletPermissionOption[];
  actorsFullAccessChecked: boolean;
  viaShortcut: boolean;
}): OrvletPermissionOption {
  if (!input.actorsFullAccessChecked || input.viaShortcut) return input.option;
  if (getPermissionOptionDisplayKind(input.option.kind) !== "allowOnce") return input.option;
  return input.options.find(isWorkflowActorsFullAccessOption) ?? input.option;
}

/**
 * Maps a digit key to the index of a numbered primary option, or null. Only the first three
 * primary options have shortcuts; disclosed options (Full access) never do.
 */
export function resolvePermissionDigitShortcut(key: string, primaryCount: number): number | null {
  if (!/^[1-3]$/.test(key)) return null;
  const index = Number(key) - 1;
  return index < primaryCount ? index : null;
}

/**
 * The option an Approve/Deny keyboard shortcut answers with (specs/keyboard-navigation.md): the first
 * primary one-time allow or one-time deny. Full access, "always" rules and custom choices are never
 * chosen by a shortcut; null means the shortcut does nothing for this request.
 */
export function resolvePermissionShortcutOption(
  options: readonly OrvletPermissionOption[],
  action: "approve" | "deny",
): OrvletPermissionOption | null {
  const wanted = action === "approve" ? "allowOnce" : "rejectOnce";
  return (
    partitionPermissionOptions(options).primary.find(
      (option) =>
        !permissionOptionRequiresConfirmation(option) &&
        option.optionId !== PERMISSION_FULL_ACCESS_OPTION_ID &&
        getPermissionOptionDisplayKind(option.kind) === wanted,
    ) ?? null
  );
}

/**
 * Digit shortcuts answer only a plain digit press. ⌘1…⌘9 (go to task) or any other modified or
 * already-handled key must never answer a permission request (specs/keyboard-navigation.md).
 */
export function isPlainPermissionDigitEvent(event: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  defaultPrevented: boolean;
}): boolean {
  return (
    /^[0-9]$/.test(event.key) &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.defaultPrevented
  );
}
