/**
 * Opens a workspace terminal with a command already typed at the prompt (specs/onboarding.md,
 * "Welcome wizard", row 3197). The onboarding dialog asks; the workspace shell owns the side
 * pane. The command is never run by this request: the user still presses Enter.
 */
export interface WelcomeTerminalRequest {
  cwd: string;
  title: string;
  /** Exactly the command line to place at the shell prompt, without a trailing newline. */
  command: string;
  /** Kept for the terminal tab's initial input plumbing; matches the shell's own input. */
  initialInput: string;
}

const WELCOME_TERMINAL_EVENT = "orvlet:welcome-terminal";

/** Returns false when no workspace shell handled the request. */
export function requestWelcomeTerminal(request: WelcomeTerminalRequest): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent(WELCOME_TERMINAL_EVENT, { detail: request, cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

export function addWelcomeTerminalListener(
  listener: (request: WelcomeTerminalRequest) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail as Partial<WelcomeTerminalRequest> | null;
    if (
      !detail ||
      typeof detail.cwd !== "string" ||
      typeof detail.title !== "string" ||
      typeof detail.command !== "string" ||
      typeof detail.initialInput !== "string" ||
      event.defaultPrevented
    ) {
      return;
    }
    event.preventDefault();
    listener(detail as WelcomeTerminalRequest);
  };
  window.addEventListener(WELCOME_TERMINAL_EVENT, handler);
  return () => window.removeEventListener(WELCOME_TERMINAL_EVENT, handler);
}
