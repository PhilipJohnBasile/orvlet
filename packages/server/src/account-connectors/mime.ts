// A bounded MIME reader for messages the account connectors read (specs/account-connectors.md,
// "mail_read"): headers with RFC 2047 encoded words, multipart bodies, base64 and quoted-printable,
// charsets through TextDecoder, the plain-text body (HTML turned into text) and attachment names.
// Message content is untrusted: depth, part count and output size are bounded.

const MAX_DEPTH = 8;
const MAX_PARTS = 100;

export interface MimeHeaders {
  get(name: string): string | undefined;
  all(name: string): string[];
}

export interface ParsedMimeMessage {
  headers: MimeHeaders;
  text: string;
  textTruncated: boolean;
  attachments: Array<{ name: string; size: number }>;
}

function splitHeaderBlock(raw: Buffer): { head: string; body: Buffer } {
  let index = raw.indexOf("\r\n\r\n", 0, "latin1");
  let gap = 4;
  const lf = raw.indexOf("\n\n", 0, "latin1");
  if (lf >= 0 && (index < 0 || lf < index)) {
    index = lf;
    gap = 2;
  }
  if (index < 0) return { head: raw.toString("latin1"), body: Buffer.alloc(0) };
  return { head: raw.subarray(0, index).toString("latin1"), body: raw.subarray(index + gap) };
}

/** Header fields with folded lines unfolded; names compared without case. */
export function parseHeaderBlock(head: string): MimeHeaders {
  const fields = new Map<string, string[]>();
  let current: { name: string; value: string } | null = null;
  const commit = () => {
    if (!current) return;
    const list = fields.get(current.name) ?? [];
    list.push(current.value.trim());
    fields.set(current.name, list);
  };
  for (const line of head.split(/\r?\n/u)) {
    if (/^[ \t]/u.test(line) && current) {
      current.value += ` ${line.trim()}`;
      continue;
    }
    commit();
    const colon = line.indexOf(":");
    current = colon > 0 ? { name: line.slice(0, colon).trim().toLowerCase(), value: line.slice(colon + 1) } : null;
  }
  commit();
  return {
    get: (name) => fields.get(name.toLowerCase())?.[0],
    all: (name) => fields.get(name.toLowerCase()) ?? [],
  };
}

export function decodeCharset(bytes: Buffer, charset: string | undefined): string {
  const label = (charset ?? "utf-8").trim().toLowerCase().replace(/^"|"$/gu, "") || "utf-8";
  try {
    return new TextDecoder(label === "us-ascii" ? "utf-8" : label, { fatal: false }).decode(bytes);
  } catch {
    // An unknown label: latin1 keeps every byte visible instead of dropping the text.
    return bytes.toString("latin1");
  }
}

function decodeQuotedPrintable(text: string, header: boolean): Buffer {
  const source = header ? text.replace(/_/gu, " ") : text.replace(/=\r?\n/gu, "");
  const bytes: number[] = [];
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!;
    const hex = source.slice(index + 1, index + 3);
    if (char === "=" && /^[0-9A-Fa-f]{2}$/u.test(hex)) {
      bytes.push(Number.parseInt(hex, 16));
      index += 2;
    } else {
      const code = char.charCodeAt(0);
      if (code < 256) bytes.push(code);
      else for (const byte of Buffer.from(char, "utf8")) bytes.push(byte);
    }
  }
  return Buffer.from(bytes);
}

/** RFC 2047 encoded words (`=?utf-8?B?…?=`); adjacent words separated only by space are joined. */
export function decodeEncodedWords(value: string): string {
  return value
    .replace(/(=\?[^?\s]+\?[BbQq]\?[^?\s]*\?=)\s+(?==\?[^?\s]+\?[BbQq]\?)/gu, "$1")
    .replace(/=\?([^?\s]+)\?([BbQq])\?([^?\s]*)\?=/gu, (_match, charset: string, encoding: string, text: string) => {
      const bytes = encoding.toUpperCase() === "B" ? Buffer.from(text, "base64") : decodeQuotedPrintable(text, true);
      return decodeCharset(bytes, charset.split("*")[0]);
    });
}

/** `type/subtype; a=b; c="d e"` (RFC 2231 continuations and charsets joined). */
export function parseContentValue(value: string | undefined): { value: string; params: Map<string, string> } {
  const params = new Map<string, string>();
  if (!value) return { value: "", params };
  const parts: string[] = [];
  let current = "";
  let quoted = false;
  for (const char of value) {
    if (char === '"') quoted = !quoted;
    if (char === ";" && !quoted) {
      parts.push(current);
      current = "";
    } else current += char;
  }
  parts.push(current);
  const continued = new Map<string, Array<{ index: number; text: string; encoded: boolean }>>();
  for (const part of parts.slice(1)) {
    const equals = part.indexOf("=");
    if (equals < 0) continue;
    const key = part.slice(0, equals).trim().toLowerCase();
    let text = part.slice(equals + 1).trim();
    if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) text = text.slice(1, -1).replace(/\\(.)/gu, "$1");
    const section = /^([^*]+)\*(\d+)?(\*)?$/u.exec(key);
    if (section) {
      const list = continued.get(section[1]!) ?? [];
      list.push({ index: Number(section[2] ?? 0), text, encoded: section[3] === "*" || (section[2] === undefined && key.endsWith("*")) });
      continued.set(section[1]!, list);
    } else {
      params.set(key, text);
    }
  }
  for (const [key, list] of continued) {
    list.sort((left, right) => left.index - right.index);
    const first = list[0]!;
    let charset = "utf-8";
    const pieces = list.map((piece, position) => {
      if (!piece.encoded) return piece.text;
      let text = piece.text;
      if (position === 0 && first.encoded) {
        const match = /^([^']*)'[^']*'(.*)$/u.exec(text);
        if (match) {
          charset = match[1] || charset;
          text = match[2]!;
        }
      }
      return text;
    });
    const joined = list.some((piece) => piece.encoded) ? decodeCharset(Buffer.from(pieces.join("").replace(/%([0-9A-Fa-f]{2})/gu, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))), "latin1"), charset) : pieces.join("");
    params.set(key, joined);
  }
  return { value: parts[0]!.trim().toLowerCase(), params };
}

function decodeTransfer(body: Buffer, encoding: string | undefined): Buffer {
  const kind = (encoding ?? "").trim().toLowerCase();
  if (kind === "base64") return Buffer.from(body.toString("latin1").replace(/[^A-Za-z0-9+/=]/gu, ""), "base64");
  if (kind === "quoted-printable") return decodeQuotedPrintable(body.toString("latin1"), false);
  return body;
}

/** Visible text of an HTML body: scripts and styles dropped, blocks become lines, entities decoded. */
export function htmlToText(html: string): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return html
    .replace(/<(script|style|head)\b[\s\S]*?<\/\1\s*>/giu, "")
    .replace(/<br\s*\/?>/giu, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6]|blockquote|table)\s*>/giu, "\n")
    .replace(/<[^>]*>/gu, "")
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/giu, (match, entity: string) => {
      if (entity.startsWith("#x") || entity.startsWith("#X")) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16) || 32);
      if (entity.startsWith("#")) return String.fromCodePoint(Number(entity.slice(1)) || 32);
      return named[entity.toLowerCase()] ?? match;
    })
    .replace(/[ \t]+\n/gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

interface Collected {
  plain: string[];
  html: string[];
  attachments: Array<{ name: string; size: number }>;
  parts: number;
}

function walk(raw: Buffer, collected: Collected, depth: number): void {
  collected.parts += 1;
  if (depth > MAX_DEPTH || collected.parts > MAX_PARTS) return;
  const { head, body } = splitHeaderBlock(raw);
  const headers = parseHeaderBlock(head);
  const type = parseContentValue(headers.get("content-type") ?? "text/plain");
  const disposition = parseContentValue(headers.get("content-disposition"));
  const filename = disposition.params.get("filename") ?? type.params.get("name");
  if (type.value.startsWith("multipart/")) {
    const boundary = type.params.get("boundary");
    if (!boundary) return;
    const marker = `--${boundary}`.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const text = body.toString("latin1");
    // Everything after the closing delimiter is the epilogue, never a part.
    const closing = new RegExp(`(?:^|\\r?\\n)${marker}--`, "u").exec(text);
    const scoped = closing ? text.slice(0, closing.index) : text;
    const pieces = scoped.split(new RegExp(`(?:^|\\r?\\n)${marker}[ \\t]*(?:\\r?\\n|$)`, "u"));
    // pieces[0] is the preamble.
    for (const piece of pieces.slice(1, MAX_PARTS)) {
      if (piece.trim() === "") continue;
      walk(Buffer.from(piece, "latin1"), collected, depth + 1);
    }
    return;
  }
  const decoded = decodeTransfer(body, headers.get("content-transfer-encoding"));
  if (disposition.value === "attachment" || (filename && !type.value.startsWith("text/"))) {
    collected.attachments.push({ name: decodeEncodedWords(filename ?? "attachment").slice(0, 300), size: decoded.length });
    return;
  }
  if (type.value === "text/plain" || type.value === "") collected.plain.push(decodeCharset(decoded, type.params.get("charset")));
  else if (type.value === "text/html") collected.html.push(decodeCharset(decoded, type.params.get("charset")));
  else if (type.value === "message/rfc822") walk(decoded, collected, depth + 1);
  else if (filename || !type.value.startsWith("text/")) collected.attachments.push({ name: decodeEncodedWords(filename ?? type.value).slice(0, 300), size: decoded.length });
}

/** The message's headers, its readable text (plain text preferred) and its attachments. */
export function parseMimeMessage(raw: Buffer, maxTextChars: number): ParsedMimeMessage {
  const { head } = splitHeaderBlock(raw);
  const collected: Collected = { plain: [], html: [], attachments: [], parts: 0 };
  walk(raw, collected, 0);
  const full = (collected.plain.length > 0 ? collected.plain.join("\n\n") : htmlToText(collected.html.join("\n"))).replace(/\r\n/gu, "\n");
  return {
    headers: parseHeaderBlock(head),
    text: full.slice(0, maxTextChars),
    textTruncated: full.length > maxTextChars,
    attachments: collected.attachments.slice(0, 100),
  };
}
