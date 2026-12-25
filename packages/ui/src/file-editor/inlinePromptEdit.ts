// Inline prompt editing (specs/inline-prompt-editing.md): the request the model gets for a
// selection, the reply it gives back and the preview diff. Pure; the panel owns the flow.

export const INLINE_PROMPT_EDIT_QUERY_SOURCE = "inline_prompt_edit";
export const INLINE_PROMPT_EDIT_MAX_OUTPUT_TOKENS = 4_096;
export const INLINE_PROMPT_EDIT_TIMEOUT_MS = 120_000;
export const INLINE_PROMPT_EDIT_CONTEXT_LINES = 60;

const SYSTEM_INSTRUCTION =
  "You edit one selection of a file. Reply with only the replacement text for the selection: no explanation, " +
  "no Markdown outside a single optional code block, and keep the file's indentation and line endings style. " +
  "The surrounding lines are context; never repeat or change them.";

export interface InlineEditRequest {
  path: string;
  text: string;
  start: number;
  end: number;
  instruction: string;
}

/** The selection's range, widened to the current line when nothing is selected. */
export function inlineEditRange(text: string, start: number, end: number): { start: number; end: number } {
  if (end > start) return { start, end };
  const lineStart = text.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
  const newline = text.indexOf("\n", start);
  return { start: start === 0 ? 0 : lineStart, end: newline === -1 ? text.length : newline };
}

function lastLines(text: string, count: number): string {
  const lines = text.split("\n");
  return lines.slice(Math.max(0, lines.length - count)).join("\n");
}

function firstLines(text: string, count: number): string {
  return text.split("\n").slice(0, count).join("\n");
}

export function buildInlineEditMessages(request: InlineEditRequest): { role: "system" | "user"; content: string }[] {
  const before = lastLines(request.text.slice(0, request.start), INLINE_PROMPT_EDIT_CONTEXT_LINES);
  const selection = request.text.slice(request.start, request.end);
  const after = firstLines(request.text.slice(request.end), INLINE_PROMPT_EDIT_CONTEXT_LINES);
  const user = [
    `File: ${request.path}`,
    "Context before the selection (read-only):",
    "<before>",
    before,
    "</before>",
    "Selection to rewrite:",
    "<selection>",
    selection,
    "</selection>",
    "Context after the selection (read-only):",
    "<after>",
    after,
    "</after>",
    `Instruction: ${request.instruction.trim()}`,
  ].join("\n");
  return [
    { role: "system", content: SYSTEM_INSTRUCTION },
    { role: "user", content: user },
  ];
}

/** The replacement in a reply: one surrounding Markdown code fence is removed. */
export function extractInlineEditReplacement(reply: string): string {
  const fenced = /^\s*```[^\n]*\n([\s\S]*?)\n?```\s*$/u.exec(reply);
  if (fenced) return fenced[1]!;
  return reply.replace(/^\n+/u, "").replace(/\s+$/u, "");
}

export type InlineEditDiffLine = { kind: "context" | "remove" | "add"; text: string };

/** A line diff of the selection against the proposal (longest common subsequence). */
export function inlineEditDiff(before: string, after: string): InlineEditDiffLine[] {
  const left = before.split("\n");
  const right = after.split("\n");
  const rows = left.length;
  const columns = right.length;
  // Very large selections: show the whole block replaced rather than building a huge table.
  if (rows * columns > 4_000_000) {
    return [...left.map((text) => ({ kind: "remove" as const, text })), ...right.map((text) => ({ kind: "add" as const, text }))];
  }
  const table: number[][] = Array.from({ length: rows + 1 }, () => Array.from<number>({ length: columns + 1 }).fill(0));
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = columns - 1; j >= 0; j -= 1) {
      table[i]![j] = left[i] === right[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const lines: InlineEditDiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < rows && j < columns) {
    if (left[i] === right[j]) {
      lines.push({ kind: "context", text: left[i]! });
      i += 1;
      j += 1;
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
      lines.push({ kind: "remove", text: left[i]! });
      i += 1;
    } else {
      lines.push({ kind: "add", text: right[j]! });
      j += 1;
    }
  }
  while (i < rows) lines.push({ kind: "remove", text: left[i++]! });
  while (j < columns) lines.push({ kind: "add", text: right[j++]! });
  return lines;
}

/** A prediction can replace only one exact, nonempty occurrence in the current editor text. */
export function inlineEditProposalRange(text: string, original: string): { start: number; end: number } | null {
  if (!original) return null;
  const start = text.indexOf(original);
  if (start < 0 || text.indexOf(original, start + 1) !== -1) return null;
  return { start, end: start + original.length };
}
