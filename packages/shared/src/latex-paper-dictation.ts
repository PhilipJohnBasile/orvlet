/**
 * Voice editing of a LaTeX paper source (specs/latex-paper-workspace.md, "Voice editing"): a
 * transcript becomes literal LaTeX text inserted after, or replacing, one exact quote. Pure: the
 * caller transcribes the recording and writes the file.
 */

export class PaperDictationError extends Error {}

/** The most transcript text one dictation may insert. */
export const MAX_DICTATION_CHARS = 4000;

const LATEX_ESCAPES: Readonly<Record<string, string>> = {
  "\\": "\\textbackslash{}",
  "{": "\\{",
  "}": "\\}",
  "%": "\\%",
  "&": "\\&",
  "#": "\\#",
  $: "\\$",
  _: "\\_",
  "~": "\\textasciitilde{}",
  "^": "\\textasciicircum{}",
};

/**
 * Spoken text as literal LaTeX: whitespace (newlines included) collapses to single spaces, control
 * characters are dropped and the ten special characters are escaped, so a transcript can never start
 * a command, a group, a comment or math.
 */
export function escapeLatexText(text: string): string {
  const printable = [...text].filter((character) => {
    const code = character.charCodeAt(0);
    return code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127);
  }).join("");
  return printable
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/[\\{}%&#$_~^]/gu, (character) => LATEX_ESCAPES[character] ?? character);
}

export interface PaperDictationPlan {
  start: number;
  end: number;
  replacement: string;
  line: number;
  oldLine: string;
  newLine: string;
  /** Full text after the edit. */
  after: string;
}

function occurrencesOf(text: string, quote: string): number[] {
  const found: number[] = [];
  for (let at = text.indexOf(quote); at >= 0; at = text.indexOf(quote, at + 1)) found.push(at);
  return found;
}

/** Plans the single-span edit for one transcript (specs/latex-paper-workspace.md, "Voice editing"). */
export function planPaperDictation(
  text: string,
  options: { mode: "after" | "replace"; quote: string; occurrence?: number; transcript: string },
): PaperDictationPlan {
  if (options.quote.length === 0) throw new PaperDictationError("The quote is empty.");
  const spoken = escapeLatexText(options.transcript);
  if (spoken.length === 0) throw new PaperDictationError("Nothing was heard in the recording; nothing was written.");
  if (spoken.length > MAX_DICTATION_CHARS) throw new PaperDictationError(`The transcript is longer than ${MAX_DICTATION_CHARS} characters; dictate a shorter passage.`);
  const found = occurrencesOf(text, options.quote);
  if (found.length === 0) throw new PaperDictationError("The quote does not occur in the file.");
  if (found.length > 1 && options.occurrence === undefined) {
    throw new PaperDictationError(`The quote occurs ${found.length} times; pass --occurrence 1..${found.length}.`);
  }
  const at = found[(options.occurrence ?? 1) - 1];
  if (at === undefined) throw new PaperDictationError(`--occurrence must be between 1 and ${found.length}.`);
  let start: number;
  let end: number;
  let replacement: string;
  if (options.mode === "replace") {
    start = at;
    end = at + options.quote.length;
    replacement = spoken;
  } else {
    start = end = at + options.quote.length;
    const before = text[start - 1] ?? "";
    const next = text[start] ?? "";
    replacement = `${before === "" || /\s/u.test(before) ? "" : " "}${spoken}${/[\p{L}\p{N}]/u.test(next) ? " " : ""}`;
  }
  const after = text.slice(0, start) + replacement + text.slice(end);
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  const lineEndOld = text.indexOf("\n", end);
  const oldLine = text.slice(lineStart, lineEndOld < 0 ? text.length : lineEndOld);
  const lineEndNew = after.indexOf("\n", start + replacement.length);
  const newLine = after.slice(lineStart, lineEndNew < 0 ? after.length : lineEndNew);
  let line = 1;
  for (let index = 0; index < start; index += 1) if (text.charCodeAt(index) === 10) line += 1;
  return { start, end, replacement, line, oldLine, newLine, after };
}
