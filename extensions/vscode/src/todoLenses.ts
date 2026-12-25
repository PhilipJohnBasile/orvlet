// TODO CodeLens (specs/ide-companion.md, "TODO CodeLens", row 1869): finds the TODO comments of a
// document so the extension can show "Ask Orvlet to address this TODO" above each one. Pure and
// VS Code-free. Only TODO inside a comment counts; the comment and the file travel as the task's
// context, nothing else is read.
import { isSecretFilePath } from "@orvlet/shared/secret-file-paths";

export interface TodoComment {
  /** 0-based line of the comment. */
  line: number;
  /** The comment text from its marker, trimmed and cut at 400 characters. */
  text: string;
}

/** Line comment markers and block/doc comment starts of the common languages. */
const COMMENT_MARKERS = ["//", "#", "--", "/*", "<!--", "\"\"\"", "'''", "*"] as const;
/** Markers that start a comment only at the start of a line (Lisp and INI `;`, TeX and Matlab `%`). */
const LINE_START_MARKERS = /^\s*[;%]/u;
const TODO_WORD = /(^|[^A-Za-z0-9_])TODO(?![A-Za-z0-9_])/u;
export const TODO_LENS_MAX = 200;
export const TODO_TEXT_MAX_CHARS = 400;
/** Larger documents are skipped rather than scanned on every edit. */
export const TODO_LENS_MAX_DOCUMENT_CHARS = 2_000_000;

function commentStart(line: string): number {
  let best = LINE_START_MARKERS.test(line) ? line.search(/[;%]/u) : -1;
  for (const marker of COMMENT_MARKERS) {
    // A bare `*` only starts a comment text at the beginning of a block comment line.
    const index = marker === "*" ? (/^\s*\*(?!\/)/u.test(line) ? line.indexOf("*") : -1) : line.indexOf(marker);
    if (index >= 0 && (best < 0 || index < best)) best = index;
  }
  return best;
}

export function findTodoComments(text: string): TodoComment[] {
  if (text.length > TODO_LENS_MAX_DOCUMENT_CHARS) return [];
  const found: TodoComment[] = [];
  const lines = text.split(/\r\n|\r|\n/u);
  let inBlock = false;
  for (let line = 0; line < lines.length && found.length < TODO_LENS_MAX; line += 1) {
    const content = lines[line]!;
    let start = commentStart(content);
    if (inBlock) {
      start = 0;
      if (content.includes("*/") && !content.includes("/*")) inBlock = false;
    } else if (start >= 0 && content.slice(start).startsWith("/*") && !content.includes("*/", start + 2)) {
      inBlock = true;
    }
    if (start < 0) continue;
    const comment = content.slice(start);
    if (!TODO_WORD.test(comment)) continue;
    found.push({ line, text: comment.trim().slice(0, TODO_TEXT_MAX_CHARS) });
  }
  return found;
}

/** The lens is offered only for ordinary project files: never a file that may hold secrets. */
export function todoLensAllowed(input: { scheme: string; fsPath: string; trusted: boolean; enabled: boolean }): boolean {
  return input.enabled && input.trusted && input.scheme === "file" && !isSecretFilePath(input.fsPath);
}

/** The task prompt: ask the agent to address this TODO, naming the file and line. */
export function todoPrompt(input: { file: string; line: number; text: string }): string {
  return `Address this TODO in ${input.file} (line ${input.line}): ${input.text}\nRead the surrounding code first, make the smallest change that resolves it, and remove or update the TODO comment.`;
}
