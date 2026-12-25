// What the shell policy reviews for one tool call (specs/approval-reviewer.md, "Shell policy"):
// the command of Bash and TerminalStart, and each line a TerminalWrite submits in the context of the
// running session. Input is never shortened: when it is too long, or a terminal line cannot be
// judged on its own, the call goes to the user without a model call.

import {
  TERMINAL_START_TOOL_NAME,
  TERMINAL_WRITE_TOOL_NAME,
  terminalProgramFromId,
} from "@orvlet/contracts";
import { redactReviewerText } from "../../permission/reviewer/redaction.js";
import { shellTextForModel } from "../../permission/reviewer/shell-redaction-guard.js";
import {
  TERMINAL_LINE_BREAK,
  hasTerminalControlCharacters,
  isInterruptTerminalKey,
  type TerminalInputTracker,
} from "../terminal-input-tracker.js";

/** The most command text the model sees; longer input asks the user instead of being cut. */
export const SHELL_POLICY_MAX_SUBJECT_CHARS = 8_000;
const MAX_DESCRIPTION_CHARS = 500;
const MAX_START_COMMAND_CONTEXT_CHARS = 2_000;

const BASH_TOOL_NAME = "Bash";

export const SHELL_POLICY_TOO_LONG_REASON =
  "This command is too long for your shell policy to be checked in full.";
export const SHELL_POLICY_CONTROL_CHARACTERS_REASON =
  "This terminal input contains control characters, so it cannot be checked against your shell policy on its own.";
export const SHELL_POLICY_REDACTION_HIDES_REASON =
  "Secret redaction would hide part of this command from your shell policy.";
export const SHELL_POLICY_HISTORY_REASON =
  "The history of this terminal is too long or incomplete to check against your shell policy.";
export const SHELL_POLICY_UNKNOWN_LINE_REASON =
  "This terminal input cannot be checked against your shell policy on its own: earlier input on the same line is unknown.";

export type ShellPolicySubject =
  /** Nothing runs (not a shell tool, or a key that only interrupts). */
  | { readonly kind: "none" }
  | { readonly kind: "review"; readonly text: string }
  | { readonly kind: "ask"; readonly reason: string };

export function isShellPolicyToolName(toolName: string): boolean {
  return (
    toolName === BASH_TOOL_NAME ||
    toolName === TERMINAL_START_TOOL_NAME ||
    toolName === TERMINAL_WRITE_TOOL_NAME
  );
}

export function describeShellPolicySubject(
  toolName: string,
  input: unknown,
  sessionId: string,
  tracker: TerminalInputTracker,
): ShellPolicySubject {
  const record = isRecord(input) ? input : {};
  if (toolName === BASH_TOOL_NAME) {
    return commandSubject(
      [
        "Runs a shell command.",
        `In the background: ${record.run_in_background === true ? "yes" : "no"}`,
        ...sandboxLine(record),
        ...descriptionLine(record),
      ],
      record.command,
    );
  }
  if (toolName === TERMINAL_START_TOOL_NAME) {
    return commandSubject(
      [
        "Starts an interactive terminal session that keeps running; later input is reviewed line by line.",
        ...sandboxLine(record),
        ...descriptionLine(record),
      ],
      record.command,
    );
  }
  if (toolName === TERMINAL_WRITE_TOOL_NAME) return terminalWriteSubject(record, sessionId, tracker);
  return { kind: "none" };
}

function commandSubject(header: string[], command: unknown): ShellPolicySubject {
  const original = typeof command === "string" ? command : JSON.stringify(command ?? null);
  // Redacted word by word, or not shown at all (specs/approval-reviewer.md).
  const text = shellTextForModel(original);
  if (text === undefined) return { kind: "ask", reason: SHELL_POLICY_REDACTION_HIDES_REASON };
  if (text.length > SHELL_POLICY_MAX_SUBJECT_CHARS) return { kind: "ask", reason: SHELL_POLICY_TOO_LONG_REASON };
  return { kind: "review", text: [...header, "Command:", fence(text)].join("\n") };
}

function terminalWriteSubject(
  record: Record<string, unknown>,
  sessionId: string,
  tracker: TerminalInputTracker,
): ShellPolicySubject {
  const terminalId = typeof record.terminal_id === "string" ? record.terminal_id : "";
  const tracked = tracker.get(sessionId, terminalId);
  // The context a model would see must be free of secrets too: the start command and the line so far.
  // (A key that only interrupts runs nothing and needs no review.)
  if (typeof record.key === "string" && isInterruptTerminalKey(record.key)) return { kind: "none" };
  if (tracked && shellTextForModel(tracked.command) === undefined) {
    return { kind: "ask", reason: SHELL_POLICY_REDACTION_HIDES_REASON };
  }
  // The start command is context the model must see in full: a longer one asks, never shortened.
  if (tracked && shownShellText(tracked.command).length > MAX_START_COMMAND_CONTEXT_CHARS) {
    return { kind: "ask", reason: SHELL_POLICY_TOO_LONG_REASON };
  }
  if (tracked?.pendingLine && shellTextForModel(tracked.pendingLine) === undefined) {
    return { kind: "ask", reason: SHELL_POLICY_REDACTION_HIDES_REASON };
  }
  const pending = tracked?.pendingLine;
  const key = typeof record.key === "string" ? record.key : undefined;
  let submitted: string[];
  let leftOnLine: string | undefined;
  if (key) {
    if (isInterruptTerminalKey(key)) return { kind: "none" };
    // ctrl-d on an empty line only ends input. On a non-empty one the program may run the line: it
    // is reviewed as possibly submitted, and the tracker marks the line unknown afterwards.
    if (key === "ctrl-d" && pending === "") return { kind: "none" };
    if (key !== "enter" && key !== "ctrl-d") {
      // Editing keys submit nothing; the tracker marks the line unknown afterwards.
      return { kind: "review", text: `${terminalContext(tracked?.command, terminalId, pending)}\nPresses the key: ${key}` };
    }
    if (pending === undefined) return { kind: "ask", reason: SHELL_POLICY_UNKNOWN_LINE_REASON };
    submitted = [pending];
  } else {
    const input = typeof record.input === "string" ? record.input : "";
    if (hasTerminalControlCharacters(input)) return { kind: "ask", reason: SHELL_POLICY_CONTROL_CHARACTERS_REASON };
    const lines = input.split(TERMINAL_LINE_BREAK);
    const submit = record.submit !== false;
    const typedLines = submit ? lines : lines.slice(0, -1);
    leftOnLine = submit ? undefined : lines.at(-1);
    if (typedLines.length > 0 && pending === undefined) {
      return { kind: "ask", reason: SHELL_POLICY_UNKNOWN_LINE_REASON };
    }
    submitted = typedLines.map((line, index) => (index === 0 ? `${pending ?? ""}${line}` : line));
    if (typedLines.length === 0 && pending !== undefined) leftOnLine = `${pending}${leftOnLine ?? ""}`;
  }
  // Submitted lines are judged with everything submitted before (a variable, a function or a script
  // defined earlier); an incomplete or over-long history cannot give that context.
  if (submitted.length > 0 && (!tracked || !tracked.historyComplete)) {
    return { kind: "ask", reason: SHELL_POLICY_HISTORY_REASON };
  }
  const history = tracked?.history ?? [];
  const shown = [...history, ...submitted, ...(leftOnLine === undefined ? [] : [leftOnLine])].map((line) => shellTextForModel(line));
  if (shown.some((line) => line === undefined)) return { kind: "ask", reason: SHELL_POLICY_REDACTION_HIDES_REASON };
  // The same predicate as the approval reviewer: the whole value too, not only each line.
  const whole = [...history, ...submitted, ...(leftOnLine === undefined ? [] : [leftOnLine])].join("\n");
  if (shellTextForModel(whole) === undefined) return { kind: "ask", reason: SHELL_POLICY_REDACTION_HIDES_REASON };
  const redactedHistory = shown.slice(0, history.length) as string[];
  const redactedLines = shown.slice(history.length, history.length + submitted.length) as string[];
  const redactedLeft = leftOnLine === undefined ? undefined : shown.at(-1);
  const size = [...redactedHistory, ...redactedLines].reduce((total, line) => total + line.length + 1, redactedLeft?.length ?? 0);
  if (size > SHELL_POLICY_MAX_SUBJECT_CHARS) return { kind: "ask", reason: SHELL_POLICY_TOO_LONG_REASON };
  const sections = [terminalContext(tracked?.command, terminalId)];
  if (redactedHistory.length > 0) {
    sections.push(
      "Lines submitted to this session before (oldest first; they already ran):",
      ...redactedHistory.map((line, index) => `${index + 1}. ${fence(line)}`),
    );
  }
  if (redactedLines.length > 0) {
    sections.push(
      "Lines this write submits now (each runs in the session, in this order):",
      ...redactedLines.map((line, index) => `${index + 1}. ${fence(line)}`),
    );
  }
  if (redactedLeft !== undefined) {
    sections.push(
      pending === undefined
        ? "Text typed without submitting (earlier text on the line is unknown):"
        : "Text on the current line, typed without submitting (a full-screen program may act on it):",
      fence(redactedLeft),
    );
  }
  return { kind: "review", text: sections.join("\n") };
}

function terminalContext(command: string | undefined, terminalId: string, pending?: string): string {
  const program = terminalProgramFromId(terminalId) ?? "unknown";
  const lines = [`Types into a running interactive terminal session (program: ${program}).`];
  if (command !== undefined) {
    const redacted = shownShellText(command);
    lines.push(
      "It was started with:",
      // Callers ask before a start command longer than this could reach the model.
      fence(redacted),
    );
  }
  if (pending) lines.push("Text already on the current line:", fence(shownShellText(pending)));
  return lines.join("\n");
}

/** Shell text the caller already checked; hidden text is never replaced by a placeholder. */
function shownShellText(text: string): string {
  const shown = shellTextForModel(text);
  if (shown === undefined) throw new Error("Shell text with a secret cannot be shown to a model.");
  return shown;
}

function sandboxLine(record: Record<string, unknown>): string[] {
  return record.dangerouslyDisableSandbox === true ? ["Outside the command sandbox: yes"] : [];
}

function descriptionLine(record: Record<string, unknown>): string[] {
  if (typeof record.description !== "string" || !record.description.trim()) return [];
  const text = redactReviewerText(record.description.trim());
  return [`Description: ${text.length > MAX_DESCRIPTION_CHARS ? `${text.slice(0, MAX_DESCRIPTION_CHARS)}…` : text}`];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fence(value: string): string {
  const longest = Math.max(2, ...Array.from(value.matchAll(/`+/g), (match) => match[0].length));
  const marker = "`".repeat(longest + 1);
  return `${marker}\n${value}\n${marker}`;
}

/**
 * The TerminalWrite input the approval reviewer judges (specs/approval-reviewer.md, "TerminalWrite
 * submits are reviewed with the whole line"): when the write submits a line with text typed earlier,
 * the full line as the shell policy sees it (`submitted_text`, and the earlier part as
 * `pending_line`); `pending_line_unknown` when that earlier part cannot be known (a hard limit).
 */
export function terminalWriteReviewInput(input: unknown, sessionId: string, tracker: TerminalInputTracker): unknown {
  if (!isRecord(input)) return input;
  const terminalId = typeof input.terminal_id === "string" ? input.terminal_id : "";
  const tracked = tracker.get(sessionId, terminalId);
  const pending = tracked?.pendingLine;
  const key = typeof input.key === "string" ? input.key : undefined;
  let submitted: string[];
  if (key === "enter" || key === "ctrl-d") {
    if (pending === "") return input;
    submitted = [pending ?? ""];
  } else if (key) {
    return input;
  } else {
    const lines = (typeof input.input === "string" ? input.input : "").split(TERMINAL_LINE_BREAK);
    submitted = input.submit !== false ? lines : lines.slice(0, -1);
    if (submitted.length === 0 || pending === "") return input;
    submitted = submitted.map((line, index) => (index === 0 ? `${pending ?? ""}${line}` : line));
  }
  if (pending === undefined) return { ...input, pending_line_unknown: true };
  return { ...input, pending_line: pending, submitted_text: submitted.join("\n") };
}
