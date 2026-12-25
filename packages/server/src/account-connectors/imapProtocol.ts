// IMAP4rev1 wire format for the account connectors' mail reader (specs/account-connectors.md).
// A server's answers are untrusted: every response is bounded, a literal is read by its declared
// byte count, and anything that does not parse is refused rather than guessed at.

export type ImapValue = string | Buffer | null | ImapValue[];

export interface ImapResponse {
  /** `*` for untagged data, `+` for a continuation request, otherwise the command tag. */
  tag: string;
  /** The tokens after the tag (literals as Buffers, NIL as null, lists as arrays). */
  tokens: ImapValue[];
  /** The response as text, literals replaced by `{n}` (for status text and diagnostics only). */
  text: string;
}

export class ImapProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImapProtocolError";
  }
}

export const IMAP_LIMITS = { responseBytes: 8 * 1_048_576, lineBytes: 1_048_576, depth: 32 } as const;
const PLACEHOLDER = "\u0000";

/** Accumulates bytes from the connection and yields complete responses. */
export class ImapResponseReader {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    if (this.buffer.length > IMAP_LIMITS.responseBytes + IMAP_LIMITS.lineBytes) {
      throw new ImapProtocolError("The mail server sent a response larger than Orvlet accepts.");
    }
  }

  /** The next complete response, or null when more bytes are needed. */
  next(): ImapResponse | null {
    let offset = 0;
    let text = "";
    let shown = "";
    const literals: Buffer[] = [];
    for (;;) {
      const lineEnd = this.buffer.indexOf("\r\n", offset, "latin1");
      if (lineEnd < 0) {
        if (this.buffer.length - offset > IMAP_LIMITS.lineBytes) throw new ImapProtocolError("The mail server sent a line that is too long.");
        return null;
      }
      const lineBuffer = this.buffer.subarray(offset, lineEnd);
      if (lineBuffer.length > IMAP_LIMITS.lineBytes) throw new ImapProtocolError("The mail server sent a line that is too long.");
      if (lineBuffer.includes(0)) throw new ImapProtocolError("The mail server sent a NUL character outside a literal.");
      const line = lineBuffer.toString("utf8");
      const literal = /\{(\d{1,10})\+?\}$/u.exec(line);
      if (!literal) {
        text += line;
        shown += line;
        this.buffer = this.buffer.subarray(lineEnd + 2);
        return parseResponse(text, shown, literals);
      }
      const size = Number(literal[1]);
      if (size > IMAP_LIMITS.responseBytes) throw new ImapProtocolError("The mail server announced a literal larger than Orvlet accepts.");
      const start = lineEnd + 2;
      if (this.buffer.length < start + size) return null;
      literals.push(Buffer.from(this.buffer.subarray(start, start + size)));
      const head = line.slice(0, literal.index);
      text += `${head}${PLACEHOLDER}${literals.length - 1}${PLACEHOLDER}`;
      shown += `${head}{${size}}`;
      offset = start + size;
      if (offset > IMAP_LIMITS.responseBytes) throw new ImapProtocolError("The mail server sent a response larger than Orvlet accepts.");
    }
  }
}

function parseResponse(text: string, shown: string, literals: Buffer[]): ImapResponse {
  const space = text.indexOf(" ");
  const tag = space < 0 ? text : text.slice(0, space);
  if (!/^(?:\*|\+|[A-Za-z0-9]+)$/u.test(tag)) throw new ImapProtocolError("The mail server sent a response without a valid tag.");
  if (tag === "+") return { tag, tokens: [], text: shown };
  const rest = space < 0 ? "" : text.slice(space + 1);
  // A status response keeps its human-readable text as text: only the status and its code are tokens.
  const status = /^(OK|NO|BAD|BYE|PREAUTH)(?: (\[[^\]\u0000]*\]))?(?: |$)/iu.exec(rest);
  if (status) return { tag, tokens: [status[1]!.toUpperCase(), ...(status[2] ? [status[2]] : [])], text: shown };
  return { tag, tokens: tokenize(rest, literals), text: shown };
}

/** Tokens of one response: atoms (with any `[...]` section kept inside), strings, literals, lists. */
export function tokenize(text: string, literals: readonly Buffer[]): ImapValue[] {
  let position = 0;
  const parseList = (depth: number, closing: boolean): ImapValue[] => {
    if (depth > IMAP_LIMITS.depth) throw new ImapProtocolError("The mail server sent lists nested too deeply.");
    const values: ImapValue[] = [];
    for (;;) {
      while (text[position] === " ") position += 1;
      if (position >= text.length) {
        if (closing) throw new ImapProtocolError("The mail server sent an unclosed list.");
        return values;
      }
      const char = text[position]!;
      if (char === ")") {
        if (!closing) throw new ImapProtocolError("The mail server sent an unexpected closing parenthesis.");
        position += 1;
        return values;
      }
      if (char === "(") {
        position += 1;
        values.push(parseList(depth + 1, true));
      } else if (char === '"') {
        values.push(parseQuoted());
      } else if (char === PLACEHOLDER) {
        const end = text.indexOf(PLACEHOLDER, position + 1);
        const index = Number(text.slice(position + 1, end));
        if (end < 0 || !Number.isInteger(index) || !literals[index]) throw new ImapProtocolError("The mail server sent a broken literal.");
        values.push(literals[index]!);
        position = end + 1;
      } else {
        const atom = parseAtom();
        values.push(atom.toUpperCase() === "NIL" ? null : atom);
      }
    }
  };
  const parseQuoted = (): string => {
    let value = "";
    position += 1;
    for (;;) {
      if (position >= text.length) throw new ImapProtocolError("The mail server sent an unterminated string.");
      const char = text[position]!;
      if (char === "\\") {
        const escaped = text[position + 1];
        if (escaped !== "\\" && escaped !== '"') throw new ImapProtocolError("The mail server sent an invalid escape in a string.");
        value += escaped;
        position += 2;
      } else if (char === '"') {
        position += 1;
        return value;
      } else {
        value += char;
        position += 1;
      }
    }
  };
  const parseAtom = (): string => {
    const start = position;
    while (position < text.length) {
      const char = text[position]!;
      if (char === "[") {
        const close = text.indexOf("]", position);
        if (close < 0) throw new ImapProtocolError("The mail server sent an unclosed section.");
        position = close + 1;
        continue;
      }
      if (char === " " || char === "(" || char === ")" || char === '"' || char === PLACEHOLDER) break;
      position += 1;
    }
    if (position === start) throw new ImapProtocolError("The mail server sent an empty token.");
    return text.slice(start, position);
  };
  return parseList(0, false);
}

/** A string token (an atom, a quoted string or a literal), else null. */
export function imapString(value: ImapValue | undefined): string | null {
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  return null;
}

/** An IMAP string argument: quoted when it is printable ASCII, else a literal. */
export function imapArgument(value: string): string | { literal: Buffer } {
  if (/^[ -~]*$/u.test(value)) return `"${value.replace(/[\\"]/gu, (char) => `\\${char}`)}"`;
  if (/[\r\n\u0000]/u.test(value)) throw new ImapProtocolError("A line break or NUL cannot be sent to the mail server.");
  return { literal: Buffer.from(value, "utf8") };
}

/** Mailbox names in IMAP's modified UTF-7 (RFC 3501 §5.1.3). */
export function encodeMailboxName(name: string): string {
  let result = "";
  let pending = "";
  const flush = () => {
    if (!pending) return;
    const bytes = Buffer.alloc(pending.length * 2);
    for (let index = 0; index < pending.length; index += 1) bytes.writeUInt16BE(pending.charCodeAt(index), index * 2);
    result += `&${bytes.toString("base64").replace(/=+$/u, "").replace(/\//gu, ",")}-`;
    pending = "";
  };
  for (const char of name) {
    const code = char.codePointAt(0)!;
    if (code >= 0x20 && code <= 0x7e) {
      flush();
      result += char === "&" ? "&-" : char;
    } else {
      pending += char;
    }
  }
  flush();
  return result;
}

/** The response code of a status response (`OK [UIDVALIDITY 3] …` → `UIDVALIDITY 3`), else null. */
export function responseCode(response: ImapResponse): string | null {
  const second = response.tokens[1];
  return typeof second === "string" && second.startsWith("[") && second.endsWith("]") ? second.slice(1, -1) : null;
}
