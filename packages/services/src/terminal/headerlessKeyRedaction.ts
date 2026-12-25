// Key bodies whose header was cut off (specs/interrupted-terminal-scrollback-v153-row-1230.md,
// "Redaction happens before any cut"). A terminal's output ring can drop a PEM or OpenSSH header,
// leaving bare base64 key lines that the shared redactor no longer recognizes. Pure.
//
// A run of base64-only lines is treated as key material when, together, it is long enough to be a
// key, it does not decode to readable text, and its lines are not paths. Single lines need to be
// long and high-entropy. Base64 lines right above a `-----END … KEY-----` footer always count.
// Kept: paths and file names (`/`-separated words, a `.`), identifiers, hexadecimal ids, short
// tokens, and base64 that decodes to readable text.
import { SECRET_REDACTION_MARKER } from "@orvlet/shared";

const BASE64_CHARS = /^[A-Za-z0-9+/]+={0,2}$/u;
const HEX_ONLY = /^[0-9a-fA-F]+$/u;
const KEY_FOOTER = /^-{5}END [A-Z0-9 ]*(PRIVATE KEY|KEY)-{5}$/u;
const RUN_LINE_MIN_CHARS = 16;
const RUN_MIN_TOTAL_CHARS = 120;
const RUN_LONG_LINE_CHARS = 40;
const SINGLE_LINE_MIN_CHARS = 60;
const SINGLE_LINE_MIN_DISTINCT = 20;
const READABLE_RATIO = 0.85;

function isCandidate(text: string, minChars: number): boolean {
  return text.length >= minChars && BASE64_CHARS.test(text) && !HEX_ONLY.test(text);
}

/** The short last line of a body: padded, or mixed letters and digits (never a plain word). */
function isTailLine(text: string): boolean {
  return isCandidate(text, 1) && (text.endsWith("=") || (/[A-Z]/u.test(text) && /[a-z]/u.test(text) && /[0-9]/u.test(text)));
}

/** A path or file-like line: starts like a path, or several `/` between word-like segments. */
function isPathLike(text: string): boolean {
  if (/^[/~.]/u.test(text)) return true;
  const segments = text.split("/");
  if (segments.length < 3) return false;
  return segments.every((segment) => /^[A-Za-z][A-Za-z0-9_-]*$/u.test(segment) && /[a-z]{3,}/u.test(segment) && segment.length <= 24);
}

/** Base64 that decodes to mostly printable text is content, not a key. */
function decodesToText(base64: string): boolean {
  const bytes = Buffer.from(base64.replace(/=+$/u, ""), "base64");
  if (bytes.length === 0) return false;
  let printable = 0;
  for (const byte of bytes) if (byte === 9 || byte === 10 || byte === 13 || (byte >= 32 && byte < 127)) printable += 1;
  return printable / bytes.length >= READABLE_RATIO;
}

function runIsKey(texts: readonly string[], beforeFooter: boolean): boolean {
  if (beforeFooter) return true;
  const joined = texts.join("");
  if (decodesToText(joined)) return false;
  if (texts.filter(isPathLike).length * 2 > texts.length) return false;
  if (texts.length === 1) {
    const text = texts[0]!;
    return text.length >= SINGLE_LINE_MIN_CHARS && new Set(text).size >= SINGLE_LINE_MIN_DISTINCT && !isPathLike(text);
  }
  const long = texts.filter((text) => text.length >= RUN_LONG_LINE_CHARS).length;
  return joined.length >= RUN_MIN_TOTAL_CHARS || long >= 2;
}

export function redactHeaderlessKeyBodies(lines: readonly string[]): string[] {
  const result: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const text = lines[index]!.trim();
    if (!isCandidate(text, RUN_LINE_MIN_CHARS) && !(isCandidate(text, 1) && KEY_FOOTER.test(lines[index + 1]?.trim() ?? ""))) {
      result.push(lines[index]!);
      index += 1;
      continue;
    }
    let end = index;
    // Following key-like lines, and the short last line of a body (any length) that ends the run.
    while (end + 1 < lines.length) {
      const nextText = lines[end + 1]!.trim();
      if (isCandidate(nextText, RUN_LINE_MIN_CHARS)) end += 1;
      else if (isTailLine(nextText) && end > index) {
        end += 1;
        break;
      } else break;
    }
    const texts = lines.slice(index, end + 1).map((line) => line.trim());
    const beforeFooter = KEY_FOOTER.test(lines[end + 1]?.trim() ?? "");
    if (runIsKey(texts, beforeFooter)) result.push(SECRET_REDACTION_MARKER);
    else result.push(...lines.slice(index, end + 1));
    index = end + 1;
  }
  return result;
}
