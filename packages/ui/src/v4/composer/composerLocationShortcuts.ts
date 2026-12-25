// Row 2698 (specs/composer-shortcuts-row2698.md): composer-scoped shortcuts that open the worktree
// picker, open the base-branch picker and toggle shell mode. Each can be rebound in Settings.
import { useEffect, useRef } from "react";
import type { ShortcutCommandId } from "@orvlet/shared";
import { toast } from "@/components/ui/toast.js";
import { matchesShortcutBinding, type EffectiveShortcutBindings } from "@/shortcuts/bindings.js";
import { useEffectiveShortcutBindings } from "@/shortcuts/useShortcutBindings.js";
import { requestContinueInWorktree } from "@/v4/continueInWorktreeEvents.js";

export type ComposerLocationAction = "worktree" | "baseBranch" | "shellMode";

export const COMPOSER_LOCATION_SHORTCUTS: ReadonlyArray<{ command: ShortcutCommandId; action: ComposerLocationAction }> = [
  { command: "composerOpenWorktreePicker", action: "worktree" },
  { command: "composerOpenBaseBranchPicker", action: "baseBranch" },
  { command: "composerToggleShellMode", action: "shellMode" },
];

export const OPEN_BASE_BRANCH_PICKER_EVENT = "orvlet:open-base-branch-picker";
export const TOGGLE_COMPOSER_SHELL_MODE_EVENT = "orvlet:toggle-composer-shell-mode";

/** The action a key press triggers, or null. Pure. */
export function resolveComposerLocationShortcut(
  event: Parameters<typeof matchesShortcutBinding>[0] & { defaultPrevented?: boolean },
  effective: EffectiveShortcutBindings,
): ComposerLocationAction | null {
  if (event.defaultPrevented || event.repeat || event.isComposing) return null;
  for (const entry of COMPOSER_LOCATION_SHORTCUTS) {
    for (const binding of effective[entry.command] ?? []) {
      if (matchesShortcutBinding(event, binding)) return entry.action;
    }
  }
  return null;
}

/** Runs the action. A cancelable event that nothing handles reports that honestly. */
export function runComposerLocationAction(
  action: ComposerLocationAction,
  target: { sessionId: string | null; workspacePath: string },
): boolean {
  if (action === "worktree") {
    if (!target.sessionId || !requestContinueInWorktree({ workspacePath: target.workspacePath, sessionId: target.sessionId })) {
      toast("Open a task to pick a worktree.");
      return false;
    }
    return true;
  }
  if (action === "baseBranch") {
    if (
      !target.sessionId ||
      !requestContinueInWorktree({
        workspacePath: target.workspacePath,
        sessionId: target.sessionId,
        focusBaseBranch: true,
      })
    ) {
      toast("Open a task to pick a base branch.");
      return false;
    }
    return true;
  }
  // Shell mode is handled by the composer that owns the focused input.
  const event = new CustomEvent(TOGGLE_COMPOSER_SHELL_MODE_EVENT, { detail: target, cancelable: true });
  window.dispatchEvent(event);
  if (!event.defaultPrevented) {
    toast("Shell mode is not available in this window.");
    return false;
  }
  return true;
}

export function useComposerLocationShortcuts(params: {
  inputSelector: string;
  disabled: boolean;
  sessionId: string | null;
  workspacePath: string;
}): void {
  const effective = useEffectiveShortcutBindings();
  const ref = useRef({ effective, ...params });
  ref.current = { effective, ...params };
  const { inputSelector } = params;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const state = ref.current;
      if (state.disabled) return;
      const target = event.target;
      if (!(target instanceof Element) || !target.closest(inputSelector)) return;
      const action = resolveComposerLocationShortcut(event, state.effective);
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      runComposerLocationAction(action, { sessionId: state.sessionId, workspacePath: state.workspacePath });
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [inputSelector]);
}
