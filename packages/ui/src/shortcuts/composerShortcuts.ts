/**
 * Composer shortcut resolution — a standalone module whose only consumer is
 * the LexicalChatInput keyboard behavior plugin; useAppKeyboard / menus / Web are completely unaware of
 * composer commands. It depends only on the core matchers, not on DOM / React, so it can be tested in isolation.
 */
import type { ShortcutBindingEvent } from "./bindings.js";
import { matchesShortcutBinding } from "./bindings.js";

/** The subset of composer action commands sliced from the entry table (cares about only the two, avoiding a type dependency on the full table). */
interface ComposerEffectiveBindings {
  readonly composerSend: readonly string[];
  readonly composerInsertNewline: readonly string[];
}

/** The final action for an Enter key event inside the composer. */
type ComposerKeyAction = "send" | "newline";

/**
 * Resolve composer actions from the entry table (a thin layer, unified gating strategy).
 *
 * Both `composerInsertNewline` / `composerSend` results are matched (newline is checked first:
 * a mistaken send while editing is more costly) — **Enter key is not restricted**: users can bind F9 to any key,
 * consistent with the gating strategy of other commands; a match returns the action, all non-matches return null (the caller continues with the main chain).
 *
 * Send-disabled handling (submitDisabled / mobile view enterSubmits / empty input /
 * ...) is done by the caller; this function only handles the "what the keyboard says" part.
 */
export function resolveComposerKeyAction(
  event: Pick<ShortcutBindingEvent, "key" | "code" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">,
  effective: ComposerEffectiveBindings,
  platformInfo?: { platform?: string; userAgent?: string },
): ComposerKeyAction | null {
  for (const binding of effective.composerInsertNewline ?? []) {
    if (matchesShortcutBinding(event, binding, platformInfo)) {
      return "newline";
    }
  }
  for (const binding of effective.composerSend ?? []) {
    if (matchesShortcutBinding(event, binding, platformInfo)) {
      return "send";
    }
  }
  return null;
}

/**
 * Whether a bare Enter should insert a newline (checked at the front of the main chain):
 * When the user has unbound `composerSend` (the unbinding no longer includes a bare Enter), an explicit binding array = when unset,
 * a bare Enter no longer sends and falls back to Lexical's newline — the behavior expected after "Ctrl+Enter is king" changes.
 */
export function shouldBareEnterFallThroughToNewline(effective: ComposerEffectiveBindings): boolean {
  return !effective.composerSend.includes("Enter");
}

/**
 * Three-way send mode, "Enter sends; Cmd/Ctrl+Enter required only for multiline drafts": a bare
 * Enter (no modifier) in a draft that already holds a line break inserts a newline instead of sending.
 */
export function shouldBareEnterInsertNewlineInMultilineDraft(
  event: Pick<ShortcutBindingEvent, "metaKey" | "ctrlKey" | "shiftKey" | "altKey">,
  multilineNeedsModifier: boolean,
  draftText: string,
): boolean {
  if (!multilineNeedsModifier) return false;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
  return draftText.trim().includes("\n");
}

export type StreamingSendKeyAction = "steer" | "queue" | "interrupt";

/**
 * While a reply streams: the streaming send keys (specs/conversation-actions.md). The most specific binding wins,
 * so Mod+Shift+Enter is Interrupt even though Mod+Enter and Enter are also bound.
 */
export function resolveStreamingSendKeyAction(
  event: Pick<ShortcutBindingEvent, "key" | "code" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">,
  effective: {
    readonly composerSteer?: readonly string[];
    readonly composerQueueFollowup?: readonly string[];
    readonly composerInterruptSend?: readonly string[];
  },
  platformInfo?: { platform?: string; userAgent?: string },
): StreamingSendKeyAction | null {
  const matches = (bindings: readonly string[] | undefined) =>
    (bindings ?? []).some((binding) => matchesShortcutBinding(event, binding, platformInfo));
  if (matches(effective.composerInterruptSend)) return "interrupt";
  if (matches(effective.composerQueueFollowup)) return "queue";
  if (matches(effective.composerSteer)) return "steer";
  return null;
}

/**
 * Send in background (specs/task-quick-actions.md §9): the key press matches
 * `composerSendInBackground` and neither send nor newline (send wins when both match).
 */
export function isComposerSendInBackgroundEvent(
  event: Pick<ShortcutBindingEvent, "key" | "code" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">,
  effective: ComposerEffectiveBindings & { readonly composerSendInBackground?: readonly string[] },
  platformInfo?: { platform?: string; userAgent?: string },
): boolean {
  const background = effective.composerSendInBackground ?? [];
  if (!background.some((binding) => matchesShortcutBinding(event, binding, platformInfo))) {
    return false;
  }
  return resolveComposerKeyAction(event, effective, platformInfo) === null;
}
