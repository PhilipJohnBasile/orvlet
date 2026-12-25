// Shell text with a secret never goes to a model (specs/approval-reviewer.md, "Redaction never
// hides what runs"). One predicate decides for the shell policy, the approval reviewer (hard limit
// and prompt), the tool-call review and the advisor brief: the whole value and each of its lines
// must be left unchanged by the secret redaction. Only the user's home folder may be written as `~`,
// and only where that cannot change meaning (see withHomeAsTilde).
import { homedir } from "node:os";
import { redactReviewerText } from "./redaction.js";

/** Fields that hold shell text a tool runs or types (TerminalWrite also carries its whole line). */
export const SHELL_TEXT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  Bash: ["command"],
  TerminalStart: ["command"],
  TerminalWrite: ["input", "submitted_text", "pending_line"],
};

/** What a model sees instead of a subject or command that contains a secret: never a part of it. */
export const SECRET_SUBJECT = "a command containing a secret";

// A carriage return is not a word boundary for the shell (it is part of the word).
const WORD_BOUNDARY = new Set([" ", "\t", "\n", ";", "&", "|", "(", ")", "<", ">"]);

/**
 * A home folder that can be rewritten safely: absolute, not `/`, and only letters, digits and
 * `/._-@+` (no whitespace, quotes, `$`, globs or other shell metacharacters).
 */
function rewritableHome(home: string | undefined): string | undefined {
  const trimmed = home?.replace(/\/+$/u, "");
  if (!trimmed || !/^\/[A-Za-z0-9/._@+-]+$/u.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * The user's home folder written as `~`, only where that keeps the meaning: an unquoted whole shell
 * word, or an unquoted word prefix followed by `/`. Quoted text, every other position and any text
 * with a heredoc are kept.
 */
export function withHomeAsTilde(text: string, home: string | undefined = homedir()): string {
  const target = rewritableHome(home);
  // A heredoc body is not shell words: `~` there would not expand, so text with one is kept as is.
  if (!target || text.includes("<<")) return text;
  let out = "";
  // `$'…'` (ANSI-C quoting) ends at a `'` that is not escaped with a backslash.
  let quote: "'" | '"' | "ansi" | undefined;
  // The character before `index` was escaped (`\ `, `\|`, a backslash-newline): not a boundary.
  let afterEscape = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    const escapedBefore = afterEscape;
    afterEscape = false;
    if (quote) {
      if (char === "\\" && (quote === '"' || quote === "ansi") && index + 1 < text.length) {
        out += char + text[index + 1]!;
        index += 1;
        continue;
      }
      if (char === quote || (quote === "ansi" && char === "'")) quote = undefined;
      out += char;
      continue;
    }
    if (char === "\\" && index + 1 < text.length) {
      out += char + text[index + 1]!;
      index += 1;
      afterEscape = true;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char === "'" && index > 0 && text[index - 1] === "$" && !escapedBefore ? "ansi" : char;
      out += char;
      continue;
    }
    const wordStart = index === 0 || (!escapedBefore && WORD_BOUNDARY.has(text[index - 1]!));
    if (wordStart && text.startsWith(target, index)) {
      const next = text[index + target.length];
      if (next === undefined || next === "/" || WORD_BOUNDARY.has(next)) {
        out += "~";
        index += target.length - 1;
        continue;
      }
    }
    out += char;
  }
  return out;
}

/**
 * The shell text a model may see (home folder as `~` where safe), or undefined when the secret
 * redaction would change the whole value or any of its lines: then no model sees it.
 */
export function shellTextForModel(original: string, home?: string): string | undefined {
  const text = withHomeAsTilde(original, home);
  if (redactReviewerText(text) !== text) return undefined;
  return text.split(/\r\n|\r|\n/u).every((line) => redactReviewerText(line) === line) ? text : undefined;
}

/** True when shell text cannot go to a model. */
export function redactionHidesShellSyntax(original: string, home?: string): boolean {
  return shellTextForModel(original, home) === undefined;
}

/** True when a tool input has shell text a model must not see (a hard limit for the reviewer). */
export function shellInputHasSecret(toolName: string, input: unknown, home?: string): boolean {
  if (typeof input !== "object" || input === null) return false;
  const record = input as Record<string, unknown>;
  return (SHELL_TEXT_FIELDS[toolName] ?? []).some(
    (field) => typeof record[field] === "string" && redactionHidesShellSyntax(record[field] as string, home),
  );
}

/**
 * The shell fields of a redacted tool input, replaced by their text as a model may see it. Throws
 * when a field could not be shown: callers check `shellInputHasSecret` first (a hard limit), so a
 * prompt can never contain a placeholder for hidden shell text.
 */
export function withShellFieldsForModel(toolName: string, input: unknown, redacted: unknown, home?: string): unknown {
  const fields = SHELL_TEXT_FIELDS[toolName];
  if (!fields || typeof input !== "object" || input === null || typeof redacted !== "object" || redacted === null) {
    return redacted;
  }
  const out = { ...(redacted as Record<string, unknown>) };
  for (const field of fields) {
    const value = (input as Record<string, unknown>)[field];
    if (typeof value !== "string") continue;
    const shown = shellTextForModel(value, home);
    if (shown === undefined) throw new Error("Shell text with a secret cannot be shown to a model.");
    out[field] = shown;
  }
  return out;
}

/** What a helper model sees instead of a `!` shell command message it may not see whole. */
export const SHELL_COMMAND_SECRET_MESSAGE = "a shell command containing a secret";
export const LONG_SHELL_COMMAND_MESSAGE = "a shell command too long to show";

/** True for a user message that is a shell command (`!command`, `!!command`). */
export function isShellCommandMessage(text: string | undefined): boolean {
  return typeof text === "string" && /^\s*!/u.test(text);
}

/**
 * A `!` shell command message as a helper model may see it: whole (home folder as `~` where safe)
 * or replaced whole, never redacted in part or cut. Undefined when the message is not a command.
 */
export function shellCommandMessageForModel(text: string | undefined, max: number, home?: string): string | undefined {
  if (!isShellCommandMessage(text)) return undefined;
  const shown = shellTextForModel(text!.trim(), home);
  if (shown === undefined) return SHELL_COMMAND_SECRET_MESSAGE;
  return shown.length > max ? LONG_SHELL_COMMAND_MESSAGE : shown;
}

/** Every string of a value with the user's home folder written as `~` (the shell guard's rule). */
export function withHomeAsTildeInStrings(value: unknown, home: string | undefined = homedir(), depth = 0): unknown {
  if (typeof value === "string") return withHomeAsTilde(value, home);
  if (depth > 8 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => withHomeAsTildeInStrings(item, home, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withHomeAsTildeInStrings(item, home, depth + 1)]));
}

/** A subject (a past command, path or URL) as a model may see it: whole, or replaced as a whole. */
export function subjectForModel(subject: string, home?: string): string {
  return shellTextForModel(subject, home) ?? SECRET_SUBJECT;
}
