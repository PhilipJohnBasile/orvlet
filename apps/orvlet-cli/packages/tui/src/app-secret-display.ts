// Display-only secret masking in the TUI (specs/secret-display-masking.md): the transcript shows
// secrets masked until the user confirms `/secrets show` twice within 30 seconds; `/secrets hide`
// masks them again. The choice lives only in this TUI process.
import { maskSecretsForDisplay } from "@orvlet/shared/secret-display-mask";

export const SECRETS_REVEAL_CONFIRM_WINDOW_MS = 30_000;
export const SECRETS_REVEAL_WARNING =
  "Masked secrets will be shown in this terminal and its scrollback. Type /secrets show again within 30 seconds to confirm.";

interface SecretDisplayState {
  revealed: boolean;
  pendingRevealAt?: number;
}

const state: SecretDisplayState = { revealed: false };

export function areTuiSecretsRevealed(): boolean {
  return state.revealed;
}

/** Test seam: back to the masked start state. */
export function resetTuiSecretDisplayForTests(): void {
  state.revealed = false;
  delete state.pendingRevealAt;
}

/** The text to show: masked unless the user revealed secrets. */
export function tuiSecretText(text: string): string {
  return state.revealed ? text : maskSecretsForDisplay(text).text;
}

export type SecretsCommandResult = { status: string; changed: boolean };

/** Handles `/secrets`, `/secrets show` and `/secrets hide`; undefined for any other input. */
export function handleSecretsCommand(text: string, now: number = Date.now()): SecretsCommandResult | undefined {
  const match = /^\/secrets(?:\s+(\S+))?\s*$/iu.exec(text.trim());
  if (!match) return undefined;
  const action = match[1]?.toLowerCase();
  if (action === "hide") {
    const changed = state.revealed;
    state.revealed = false;
    delete state.pendingRevealAt;
    return { status: "Secrets are masked in this transcript.", changed };
  }
  if (action === "show") {
    if (state.revealed) return { status: "Secrets are already shown. /secrets hide masks them again.", changed: false };
    if (state.pendingRevealAt !== undefined && now - state.pendingRevealAt <= SECRETS_REVEAL_CONFIRM_WINDOW_MS) {
      state.revealed = true;
      delete state.pendingRevealAt;
      return { status: "Secrets are shown in this transcript. /secrets hide masks them again.", changed: true };
    }
    state.pendingRevealAt = now;
    return {
      status: SECRETS_REVEAL_WARNING,
      changed: false,
    };
  }
  if (action === undefined) {
    return {
      status: state.revealed
        ? "Secrets are shown in this transcript. /secrets hide masks them again."
        : "Secrets in commands and tool output are masked. /secrets show reveals them (asks to confirm); /secrets hide masks them again.",
      changed: false,
    };
  }
  return { status: `Unknown /secrets option: ${action}. Use /secrets show or /secrets hide.`, changed: false };
}
