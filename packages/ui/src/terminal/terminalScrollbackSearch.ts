// Unified search over terminal scrollback (specs/terminal-search.md, "One search box"; row 2386).
// Pure: the Command Center reads each mounted terminal's buffer into lines, this module finds
// matches with a snippet and a line number, and the caller focuses the terminal and opens its find
// bar at the match. Nothing is sent to a shell.

export interface TerminalScrollbackSource {
  sessionId: string;
  label: string;
  lines: readonly string[];
}

export interface TerminalScrollbackMatch {
  sessionId: string;
  label: string;
  /** Zero-based buffer line. */
  line: number;
  /** One-based line for people. */
  lineNumber: number;
  /** Text around the first match on that line. */
  snippet: string;
  /** Column of the match in the original line. */
  column: number;
}

export interface TerminalScrollbackSearchOptions {
  /** Matches kept per terminal (default 3). */
  perTerminal?: number;
  /** Matches kept in total (default 24). */
  total?: number;
  /** Characters of context around the match (default 40 each side). */
  context?: number;
}

const DEFAULT_PER_TERMINAL = 3;
const DEFAULT_TOTAL = 24;
const DEFAULT_CONTEXT = 40;

function snippetOf(line: string, column: number, length: number, context: number): string {
  const start = Math.max(0, column - context);
  const end = Math.min(line.length, column + length + context);
  const before = start > 0 ? "…" : "";
  const after = end < line.length ? "…" : "";
  return `${before}${line.slice(start, end).trim()}${after}`;
}

/** Every non-empty line of a terminal's active buffer as plain text. */
export function readTerminalBufferLines(term: {
  buffer: { active: { length: number; getLine(index: number): { translateToString(trimRight?: boolean): string } | undefined } };
}): string[] {
  const buffer = term.buffer.active;
  const lines: string[] = [];
  for (let index = 0; index < buffer.length; index += 1) {
    lines.push(buffer.getLine(index)?.translateToString(true) ?? "");
  }
  return lines;
}

/** Case-insensitive literal search across the open terminals, in tab order. */
export function searchTerminalScrollbacks(
  sources: readonly TerminalScrollbackSource[],
  query: string,
  options: TerminalScrollbackSearchOptions = {},
): TerminalScrollbackMatch[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [];
  const perTerminal = Math.max(1, options.perTerminal ?? DEFAULT_PER_TERMINAL);
  const total = Math.max(1, options.total ?? DEFAULT_TOTAL);
  const context = Math.max(0, options.context ?? DEFAULT_CONTEXT);
  const matches: TerminalScrollbackMatch[] = [];
  for (const source of sources) {
    let found = 0;
    for (let line = 0; line < source.lines.length && found < perTerminal; line += 1) {
      const text = source.lines[line] ?? "";
      if (!text.trim()) continue;
      const column = text.toLocaleLowerCase().indexOf(needle);
      if (column < 0) continue;
      matches.push({
        sessionId: source.sessionId,
        label: source.label,
        line,
        lineNumber: line + 1,
        column,
        snippet: snippetOf(text, column, needle.length, context),
      });
      found += 1;
      if (matches.length >= total) return matches;
    }
  }
  return matches;
}

/** The find-bar query for a match: the matched text itself, so the bar highlights every occurrence. */
export function terminalMatchQuery(query: string): string {
  return query.trim();
}
