import { useSyncExternalStore } from "react";

// A program reading a password (sudo, ssh, su, gpg...) prints a prompt that ends in "password:" or
// "passphrase:" on an unfinished line and then reads without echo. The pane shows an indicator from that prompt
// until the user presses Enter or Ctrl-C/Ctrl-D, or the program prints more output on a new line (specs/terminal-workbench.md,
// "Password entry indicator").
const PROMPT = /(?:password|passphrase|passcode)(?:\s+for\s+[^\r\n:]+)?(?:\s*\([^\r\n)]*\))?\s*:\s*$/iu;
// eslint-disable-next-line no-control-regex
const ANSI = /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)|[@-Z\\-_])/gu;

export function endsWithPasswordPrompt(output: string): boolean {
  const clean = output.replace(ANSI, "");
  const lastLine = clean.slice(Math.max(clean.lastIndexOf("\n"), clean.lastIndexOf("\r")) + 1);
  return PROMPT.test(lastLine);
}

/** Strips line breaks so a multi-line clipboard becomes one line a shell will not run on paste. */
export function pasteAsOneLine(text: string): string {
  return text
    .replace(/[\r\n]+/gu, " ")
    .replace(/[ \t]{2,}/gu, " ")
    .trim();
}

export interface PasswordPromptTracker {
  readonly active: boolean;
  output(data: string): boolean;
  input(data: string): boolean;
}

/** Tracks one terminal. Both methods return the new active state. */
export function createPasswordPromptTracker(): PasswordPromptTracker {
  let active = false;
  let tail = "";
  return {
    get active() {
      return active;
    },
    output(data) {
      tail = (tail + data).slice(-512);
      if (endsWithPasswordPrompt(tail)) active = true;
      else if (active && /[\r\n]/u.test(data)) active = false;
      return active;
    },
    input(data) {
      // Enter ends the entry; Ctrl-C and Ctrl-D abandon it. Typed password characters keep it on.
      if (active && /[\r\n\u0003\u0004]/u.test(data)) {
        active = false;
        tail = "";
      }
      return active;
    },
  };
}

const trackers = new Map<string, PasswordPromptTracker>();
const reading = new Set<string>();
let snapshot: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

function publish(sessionId: string, active: boolean): void {
  if (reading.has(sessionId) === active) return;
  if (active) reading.add(sessionId);
  else reading.delete(sessionId);
  snapshot = new Set(reading);
  for (const listener of listeners) listener();
}

function trackerFor(sessionId: string): PasswordPromptTracker {
  let tracker = trackers.get(sessionId);
  if (!tracker) {
    tracker = createPasswordPromptTracker();
    trackers.set(sessionId, tracker);
  }
  return tracker;
}

export function feedTerminalPasswordOutput(sessionId: string, data: string): void {
  publish(sessionId, trackerFor(sessionId).output(data));
}

export function feedTerminalPasswordInput(sessionId: string, data: string): void {
  publish(sessionId, trackerFor(sessionId).input(data));
}

export function forgetTerminalPasswordPrompt(sessionId: string): void {
  trackers.delete(sessionId);
  publish(sessionId, false);
}

export function useTerminalReadingPassword(sessionId: string): boolean {
  const sessions = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => snapshot,
    () => snapshot,
  );
  return sessions.has(sessionId);
}

/** Whether this session is currently reading a password (predictive echo must never reveal it). */
export function isTerminalPasswordPromptActive(sessionId: string): boolean {
  return reading.has(sessionId);
}
