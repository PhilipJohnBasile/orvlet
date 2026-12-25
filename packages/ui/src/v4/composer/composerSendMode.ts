// "Send messages with" preference (specs/conversation-actions.md "Send shortcut").
// It is stored as the shortcut registry's composerSend / composerInsertNewline bindings, so the
// Shortcuts page and the composer read one source of truth.
import { COMPOSER_SEND_IN_BACKGROUND_WITH_MODIFIED_SEND } from "@orvlet/shared";

export type ComposerSendMode = "enter" | "enterMultilineMod" | "modEnter" | "custom";

type Overrides = Readonly<Record<string, readonly string[]>> | undefined;

interface ComposerBindings {
  readonly composerSend: readonly string[];
  readonly composerInsertNewline: readonly string[];
}

const MOD_ENTER = "CmdOrCtrl+Enter";

function sameBindings(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/** Reads the effective composer bindings back as one of the two choices, or custom. */
export function resolveComposerSendMode(effective: ComposerBindings): ComposerSendMode {
  const send = effective.composerSend;
  const newline = effective.composerInsertNewline;
  if (sameBindings(send, ["Enter", MOD_ENTER]) && newline.includes("Shift+Enter")) {
    return "enterMultilineMod";
  }
  if (sameBindings(send, ["Enter"]) && newline.includes("Shift+Enter")) return "enter";
  if (sameBindings(send, [MOD_ENTER]) && !newline.includes(MOD_ENTER)) return "modEnter";
  return "custom";
}

/**
 * Overrides for a choice. Enter restores the registry defaults (removes both overrides);
 * ⌘/Ctrl+Enter binds send to CmdOrCtrl+Enter and keeps Shift+Enter as an explicit newline, so a
 * bare Enter falls through to a new line (shouldBareEnterFallThroughToNewline).
 */
export function buildComposerSendModeOverrides(
  overrides: Overrides,
  mode: Exclude<ComposerSendMode, "custom">,
): Record<string, string[]> {
  const next: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (key === "composerSend" || key === "composerInsertNewline") continue;
    next[key] = [...value];
  }
  if (mode === "modEnter") {
    next.composerSend = [MOD_ENTER];
    next.composerInsertNewline = ["Shift+Enter"];
  }
  if (mode === "enterMultilineMod") {
    next.composerSend = ["Enter", MOD_ENTER];
    next.composerInsertNewline = ["Shift+Enter"];
  }
  // Send in background follows the send key (specs/task-quick-actions.md §9): ⌘Enter while Enter
  // sends, ⇧⌘Enter while ⌘Enter sends. A binding the user chose is left alone.
  const background = next.composerSendInBackground;
  const managed =
    background === undefined ||
    sameBindings(background, [MOD_ENTER]) ||
    sameBindings(background, [COMPOSER_SEND_IN_BACKGROUND_WITH_MODIFIED_SEND]);
  if (managed) {
    if (mode === "modEnter" || mode === "enterMultilineMod") {
      next.composerSendInBackground = [COMPOSER_SEND_IN_BACKGROUND_WITH_MODIFIED_SEND];
    } else {
      delete next.composerSendInBackground;
    }
  }
  return next;
}
