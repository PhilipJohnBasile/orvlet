// Turns raw pseudo-terminal output into plain text (specs/interactive-terminals.md "Output").

const ESC = "\u001b";
/** An unterminated escape sequence longer than this is dropped instead of carried over. */
const MAX_CARRY_CHARS = 256;

// CSI (ESC [ … final), OSC (ESC ] … BEL or ESC \), DCS/SOS/PM/APC (ESC P|X|^|_ … ESC \),
// charset designations (ESC ( B) and other two-character escapes.
const COMPLETE_ESCAPE =
  // eslint-disable-next-line no-control-regex
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[PX^_][^\u001b]*\u001b\\|[()*+][0-9A-Za-z]|[@A-OQ-WYZ\\=>78c])/gu;
// C1 CSI (0x9b) sequences some programs emit.
// eslint-disable-next-line no-control-regex
const C1_CSI = /\u009b[0-?]*[ -/]*[@-~]/gu;
// Control characters other than newline and tab.
// eslint-disable-next-line no-control-regex
const OTHER_CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f\u0080-\u009f]/gu;

/**
 * Streaming cleaner: feed chunks, get plain text. An escape sequence split across chunks is held
 * back until its end arrives.
 */
export class TerminalTextCleaner {
  private carry = "";

  push(chunk: string): string {
    let text = this.carry + chunk;
    this.carry = "";
    const lastEscape = text.lastIndexOf(ESC);
    if (lastEscape >= 0) {
      const tail = text.slice(lastEscape);
      COMPLETE_ESCAPE.lastIndex = 0;
      const match = COMPLETE_ESCAPE.exec(tail);
      const complete = match !== null && match.index === 0;
      if (!complete && tail.length <= MAX_CARRY_CHARS) {
        this.carry = tail;
        text = text.slice(0, lastEscape);
      }
    }
    // A trailing "\r" may be the first half of "\r\n".
    if (text.endsWith("\r")) {
      this.carry = `\r${this.carry}`;
      text = text.slice(0, -1);
    }
    return cleanTerminalText(text);
  }

  /** Text held back at the end of the stream. */
  flush(): string {
    const rest = this.carry;
    this.carry = "";
    return cleanTerminalText(rest);
  }
}

export function cleanTerminalText(raw: string): string {
  let text = raw.replace(COMPLETE_ESCAPE, "").replace(C1_CSI, "");
  // Unterminated sequence at the very end of the stream, or a lone ESC.
  text = text.replace(/\u001b[^\n]{0,64}$/u, "").replaceAll(ESC, "");
  text = text.replace(/\r+\n/gu, "\n");
  text = applyBackspaces(text);
  text = text.replaceAll("\r", "");
  return text.replace(OTHER_CONTROLS, "");
}

function applyBackspaces(text: string): string {
  if (!text.includes("\b")) return text;
  const out: string[] = [];
  for (const char of text) {
    if (char === "\b") {
      if (out.length > 0 && out[out.length - 1] !== "\n") out.pop();
      continue;
    }
    out.push(char);
  }
  return out.join("");
}
