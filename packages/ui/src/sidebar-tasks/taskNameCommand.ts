// `/name <title>` parsing (specs/core-slash-commands.md, row 2233): rename the open task from
// the composer. Pure so the validation is testable without the hook.

/** Titles longer than this are rejected in place rather than silently truncated. */
export const TASK_NAME_COMMAND_MAX_TITLE = 200;

export type ParsedTaskNameCommand =
  | { kind: "name"; title: string }
  | { kind: "invalid"; reason: "missing" | "tooLong" }
  | null;

export function parseTaskNameCommand(text: string): ParsedTaskNameCommand {
  const match = /^\/name(?:\s+([\s\S]*))?$/iu.exec(text.trim());
  if (!match) return null;
  const title = match[1]?.trim().replace(/\s+/gu, " ") ?? "";
  if (title.length === 0) return { kind: "invalid", reason: "missing" };
  if (title.length > TASK_NAME_COMMAND_MAX_TITLE) return { kind: "invalid", reason: "tooLong" };
  return { kind: "name", title };
}
