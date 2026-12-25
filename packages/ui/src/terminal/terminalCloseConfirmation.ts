// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Shared close-confirmation policy for side-pane and bottom-panel terminal tabs
// (specs/terminal-close-confirmation.md, specs/terminal-runtime-upgrades.md).
import type { ConfirmDialogRequest } from "@/store/confirmDialogStore.js";

export interface TerminalForegroundProcess {
  readonly busy: boolean;
  readonly name: string | null;
}

/** Close confirmation is enabled by default unless the user explicitly sets it to `false`. */
export function shouldConfirmCloseRunningTerminal(settingValue: boolean | undefined): boolean {
  return settingValue !== false;
}

/**
 * Checks whether closing a terminal tab/pane should ask the user first.
 * Skips foreground inspection when the user opted out (`confirmEnabled === false`), and treats
 * inspection failures as idle so closing is never blocked.
 */
export async function confirmCloseRunningTerminal(params: {
  readonly confirmEnabled: boolean | undefined;
  readonly getForegroundProcess?: () => Promise<TerminalForegroundProcess>;
  readonly requestConfirmation: (request: ConfirmDialogRequest) => Promise<boolean>;
}): Promise<boolean> {
  if (!shouldConfirmCloseRunningTerminal(params.confirmEnabled)) {
    return true;
  }
  const info = await params.getForegroundProcess?.().catch(() => null);
  if (!info?.busy) {
    return true;
  }
  return await params.requestConfirmation({
    testId: "terminal-close-confirm-dialog",
    title: "Close terminal?",
    description: `${info.name ? `"${info.name}"` : "A program"} is still running in this terminal. Closing it ends the program.`,
    confirmLabel: "Close terminal",
    confirmVariant: "destructive",
  });
}
