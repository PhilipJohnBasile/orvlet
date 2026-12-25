/**
 * Text that Orvlet puts into a terminal (specs/terminal-workbench.md, "Principles"): sanitizing,
 * the multi-line rule and the risk check that decides whether a suggested command may be run with
 * one click. Pure.
 */

export const TERMINAL_INSERTION_MAX_CHARS = 64 * 1024;

export type TerminalInsertionResult =
  | { ok: true; text: string; multiline: boolean }
  | { ok: false; reason: "empty" | "too-long" | "multiline"; message: string };

/**
 * Removes every C0 control character except newline and tab, DEL and every C1 control character,
 * and turns CR LF / CR into LF. An escape sequence can therefore never reach the terminal.
 */
export function sanitizeTerminalText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    // oxlint-disable-next-line eslint(no-control-regex) -- terminal text is filtered for control characters on purpose.
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, "");
}

/**
 * Prepares text for insertion at a terminal prompt. Multi-line text is accepted only when the
 * shell enabled bracketed paste, so its newlines cannot execute anything.
 */
export function prepareTerminalInsertion(
  text: string,
  options: { bracketedPaste: boolean },
): TerminalInsertionResult {
  const clean = sanitizeTerminalText(text).replace(/\n+$/, "");
  if (!clean.trim()) return { ok: false, reason: "empty", message: "There is nothing to insert." };
  if (clean.length > TERMINAL_INSERTION_MAX_CHARS) {
    return { ok: false, reason: "too-long", message: "This text is too long to insert into a terminal." };
  }
  const multiline = clean.includes("\n");
  if (multiline && !options.bracketedPaste) {
    return {
      ok: false,
      reason: "multiline",
      message: "This terminal cannot take several lines safely. Insert one line at a time.",
    };
  }
  return { ok: true, text: clean, multiline };
}

/** Bracketed paste wrapping for text written straight to a PTY (a terminal of another window part). */
export function bracketTerminalPaste(text: string, bracketedPaste: boolean): string {
  const body = text.replace(/\n/g, "\r");
  return bracketedPaste ? `\u001b[200~${body}\u001b[201~` : body;
}

/**
 * Whether a paste by the user must be confirmed first (row 2444): without bracketed paste a carriage
 * return or line feed in pasted text is read by the shell as Enter and can run a command. CR-only, LF and
 * CRLF all count. With bracketed paste the program receives the text as one paste, so no confirmation.
 */
export function pasteNeedsConfirmation(text: string, bracketedPaste: boolean): boolean {
  return !bracketedPaste && /[\r\n]/.test(text);
}

const RISK_RULES: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /(^|[\s;&|(])(sudo|doas|su)(\s|$)/, reason: "Runs with administrator rights" },
  {
    pattern: /(^|[\s;&|(])rm\s+(?:-[A-Za-z]*[rR][A-Za-z]*|--recursive)\b/,
    reason: "Deletes folders recursively",
  },
  { pattern: /(^|[\s;&|(])rm\s+(?:-[A-Za-z]*f[A-Za-z]*\s+)*(?:\/|~|\*|\$HOME)(\s|$|\/\s)/, reason: "Deletes broadly" },
  { pattern: /\bgit\s+push\b[^;&|]*\s(?:-f|--force|--force-with-lease)\b/, reason: "Force-pushes" },
  { pattern: /\bgit\s+reset\b[^;&|]*--hard\b/, reason: "Discards local changes" },
  { pattern: /\bgit\s+clean\b[^;&|]*-[A-Za-z]*f/, reason: "Deletes untracked files" },
  { pattern: /\bgit\s+checkout\s+(?:--\s+)?\.(\s|$)/, reason: "Discards local changes" },
  { pattern: /\b(curl|wget)\b[^|;&]*\|\s*(sudo\s+)?(ba|z|da|k|c)?sh\b/, reason: "Runs a downloaded script" },
  { pattern: /\b(curl|wget)\b[^|;&]*\|\s*(sudo\s+)?(python3?|node|perl|ruby)\b/, reason: "Runs a downloaded script" },
  { pattern: /(^|[\s;&|(])(mkfs(\.\w+)?|fdisk|diskutil\s+(erase\w*|partition\w*|zero\w*))\b/, reason: "Changes disks" },
  { pattern: /(^|[\s;&|(])dd\s[^;&|]*\bof=\/dev\//, reason: "Writes to a device" },
  { pattern: />\s*\/dev\/(sd|disk|nvme|rdisk)/, reason: "Writes to a device" },
  { pattern: /(^|[\s;&|(])(chmod|chown)\s+(-[A-Za-z]*R[A-Za-z]*|--recursive)\b/, reason: "Changes permissions recursively" },
  { pattern: /(^|[\s;&|(])(shutdown|reboot|halt|poweroff)(\s|$)/, reason: "Shuts down the computer" },
  { pattern: /\bkill\s+-(9|KILL)\s+-1\b/, reason: "Stops every process" },
  { pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;?\s*:/, reason: "Starts processes without limit" },
  { pattern: /(^|[\s;&|(])eval\s/, reason: "Evaluates generated code" },
  { pattern: /\bhistory\s+-c\b/, reason: "Clears shell history" },
];

/** Whether a command may only be inserted, never run with one click, and why. */
export function assessShellCommandRisk(command: string): { risky: boolean; reasons: string[] } {
  const reasons: string[] = [];
  for (const rule of RISK_RULES) {
    if (rule.pattern.test(command) && !reasons.includes(rule.reason)) reasons.push(rule.reason);
  }
  return { risky: reasons.length > 0, reasons };
}

/** Quotes one value for a POSIX shell (single quotes; empty becomes ''). */
export function quoteShellArgument(value: string): string {
  if (value !== "" && /^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export type TerminalPtyReplyKind = "kitty-graphics" | "drag-drop" | "window-title" | "osc-report";

// Strips C0 controls (0x00-0x1F), DEL (0x7F), and C1 controls (0x80-0x9F) including ESC (0x1B),
// CSI (0x9B), OSC (0x9D), ST (0x9C), CR, LF, and BEL so crafted files cannot inject PTY commands.
// eslint-disable-next-line no-control-regex
const UNSAFE_PTY_CONTROL_PATTERN = /[\u0000-\u001f\u007f-\u009f]/gu;
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_SEQUENCE_PATTERN = /\u001b(?:\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/gu;
const MAX_PTY_REPLY_CHARS = 4096;

export interface SanitizedPtyReply {
  readonly safePayload: string;
  readonly strippedCharacters: number;
  readonly truncated: boolean;
}

/**
 * Sanitizes untrusted reply data (Kitty graphics IDs/messages, drag-drop filenames, window titles)
 * before writing back to a terminal PTY. Prevents control-character and escape injection.
 */
export function sanitizeTerminalPtyReply(
  rawPayload: string,
  kind: TerminalPtyReplyKind,
): SanitizedPtyReply {
  const withoutAnsi = rawPayload.replace(ANSI_ESCAPE_SEQUENCE_PATTERN, "");
  let cleaned = withoutAnsi.replace(UNSAFE_PTY_CONTROL_PATTERN, "");
  if (kind === "kitty-graphics") {
    // Kitty graphics ack payloads only need printable ASCII key=value / semicolon / status tokens.
    cleaned = cleaned.replace(/[^\x20-\x7e]/gu, "");
  }
  const truncated = cleaned.length > MAX_PTY_REPLY_CHARS;
  const safePayload = truncated ? cleaned.slice(0, MAX_PTY_REPLY_CHARS) : cleaned;
  const strippedCharacters = Math.max(0, rawPayload.length - safePayload.length);
  return { safePayload, strippedCharacters, truncated };
}

/** A custom tab name crosses the terminal-host protocol as at most 200 UTF-16 units. */
export function sanitizeTerminalTitle(name: string): string {
  return sanitizeTerminalPtyReply(name, "window-title")
    .safePayload.trim().slice(0, 200).replace(/[\ud800-\udbff]$/u, "");
}
