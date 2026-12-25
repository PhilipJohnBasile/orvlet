// Recent output of the user's integrated terminals, kept on the Host for UserTerminalRead
// (specs/interactive-terminals.md, "Reading the user's terminal"). Bounded, in memory only, never
// persisted or logged; dropped when the terminal closes.

/** Characters of raw output kept per terminal (the oldest are dropped first). */
export const TERMINAL_OUTPUT_BUFFER_CHARS = 256 * 1024;

export class TerminalOutputBuffer {
  private chunks: string[] = [];
  private size = 0;
  private dropped = false;

  constructor(private readonly maxChars = TERMINAL_OUTPUT_BUFFER_CHARS) {}

  append(data: string): void {
    if (!data) return;
    this.chunks.push(data);
    this.size += data.length;
    while (this.size > this.maxChars && this.chunks.length > 0) {
      const overflow = this.size - this.maxChars;
      const first = this.chunks[0]!;
      if (first.length <= overflow) {
        this.chunks.shift();
        this.size -= first.length;
      } else {
        this.chunks[0] = first.slice(overflow);
        this.size -= overflow;
      }
      this.dropped = true;
    }
  }

  /** Raw text kept, and whether older output was dropped. */
  snapshot(): { text: string; dropped: boolean } {
    return { text: this.chunks.join(""), dropped: this.dropped };
  }
}

// CSI (ESC [ … final), OSC (ESC ] … BEL or ESC \; an unterminated one ends at the line, so the output after it stays), other two-character escapes, and C1 CSI.
const ANSI_PATTERN =
  // eslint-disable-next-line no-control-regex
  /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\][^\u0007\u001b\n]*(?=\n|\u001b|$)|\u001b[PX^_][^\u001b]*\u001b\\|\u001b[@-Z\\-_]|\u009b[0-?]*[ -/]*[@-~]/gu;

/**
 * Removes each backspace with the character before it, in one pass. Replacing them one at a time was
 * quadratic: a backspace spinner filling the 256 KB buffer blocked the Host for seconds.
 */
function applyBackspaces(line: string): string {
  const kept: string[] = [];
  for (const char of line) {
    if (char === "\u0008") kept.pop();
    else kept.push(char);
  }
  return kept.join("");
}

/**
 * Terminal output as the lines a user sees: control sequences removed, a carriage return starts the
 * line over (progress bars), a backspace removes the character before it, other control characters
 * except tab are dropped.
 */
export function terminalTextToLines(raw: string): string[] {
  // A carriage return right before a newline (zsh sends "\r\r\n") ends the line, it does not clear it.
  const text = raw.replace(ANSI_PATTERN, "").replace(/\r+\n/gu, "\n");
  return text.split("\n").map((line) => {
    const lastReturn = line.lastIndexOf("\r");
    let visible = lastReturn >= 0 ? line.slice(lastReturn + 1) : line;
    if (visible.includes("\u0008")) visible = applyBackspaces(visible);
    // eslint-disable-next-line no-control-regex
    return visible.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/gu, "").trimEnd();
  });
}

/** The last `maxLines` lines (at most `maxChars` characters), without trailing blank lines. */
export function tailTerminalLines(
  raw: string,
  maxLines: number,
  maxChars: number,
  olderDropped = false,
): { lines: string[]; truncated: boolean } {
  const lines = terminalTextToLines(raw);
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  let start = Math.max(0, lines.length - maxLines);
  let chars = 0;
  for (let index = lines.length - 1; index >= start; index -= 1) {
    chars += lines[index]!.length + 1;
    if (chars > maxChars) {
      start = index + 1;
      break;
    }
  }
  return { lines: lines.slice(start), truncated: olderDropped || start > 0 };
}
