// Display-only masking of secrets in shown commands, tool output and replayed history
// (specs/secret-display-masking.md). Uses the privacy filter's `secret` detector, so display and the
// filter agree on what a secret is, plus shell-, config- and URL-oriented rules for values passed
// under a secret name. Detection runs on a normalized view (no terminal escapes or zero-width
// characters; full-width ASCII, confusable letters and `%3D` folded) and masks are applied to the
// original text. Pure; never applied to what runs, is stored or reaches a model.
import { detectPrivacyFilterSpans } from "./privacy-filter/detectors.js";
import { isSecretName, looksLikeSecretLiteral } from "./privacy-filter/secret-patterns.js";
import { cookieValueSpans, shellCommandPasswordSpans } from "./secret-display-shell-commands.js";

export const SECRET_DISPLAY_MASK = "••••••••";

export interface MaskedDisplayText {
  text: string;
  /** How many values were masked. */
  masked: number;
}

interface Span {
  start: number;
  end: number;
}

// One assignment value: double-quoted with escapes (may span lines), ANSI-C `$'…'`, single-quoted
// (may span lines), a backtick command, or unquoted with backslash escapes.
const ASSIGNMENT_VALUE =
  String.raw`("(?:[^"\\]|\\[\s\S])*"|\$'(?:[^'\\]|\\[\s\S])*'|'[^']*'|` +
  "`[^`]*`" +
  String.raw`|(?:\\[\s\S]|[^\s;&|'"` +
  "`" +
  String.raw`\\])+)`;
// `NAME=value` with `=` attached, after `export`, a separator, an opening quote, `:` (npm's
// `//registry/:_authToken=`), `/` or `=` (`--from-literal=password=…`), or at the start.
// A literal `\n`, `\r` or `\t` escape (printf/echo -e strings) also starts a new assignment.
const SHELL_ASSIGNMENT = new RegExp(String.raw`(?:^|[\s;&|("':/=]|\\[nrt])(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=` + ASSIGNMENT_VALUE, "g");
// `name = value` / `$name = value` / `const name = value` (whitespace around `=`): code or config.
// Only a literal value counts here (see isSpacedAssignmentLiteral).
const SPACED_ASSIGNMENT = new RegExp(
  String.raw`(?:^|[\s;&|("'{,])(?:(?:export|const|let|var|my|our|local|readonly|declare(?:\s+-\w+)?)\s+)?\$?([A-Za-z_][A-Za-z0-9_]*)(?:[ \t]+=[ \t]*|[ \t]*=[ \t]+)` +
    ASSIGNMENT_VALUE,
  "g",
);
// An assignment that opens a quoted argument: the value runs to the matching closing quote.
const QUOTED_ARGUMENT_ASSIGNMENT = /(["'])(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=((?:\\[\s\S]|(?!\1)[^\\\n])+)\1/g;
// `--password value`, `--api-key=value`, `-token value`; only `=` admits a leading `-` literal.
const SECRET_FLAG = /(?:^|\s)--?([A-Za-z][A-Za-z0-9_-]*)(?:=|[ \t]+(?!-))("[^"\n]*"|'[^'\n]*'|[^\s;&|'"`]+)/g;
// `X-Api-Key: value` / `password: value` (headers, config lines).
const NAMED_COLON_VALUE = /(?:^|[\s"'{,])([A-Za-z][A-Za-z0-9_-]*):[ \t]*([^\s"',;}]+)/g;
// `password => 'value'` (Perl, Ruby, PHP arrays): quoted literals only.
const HASH_ROCKET = /(?:^|[\s{(,:])["':]?([A-Za-z_][A-Za-z0-9_]*)["']?[ \t]*=>[ \t]*("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')/g;
// A YAML/JSON key whose value is on the next, indented line(s): `"password":\n  "…"`,
// `password:\n  …`, `private_key: |\n  …`.
const NEXT_LINE_VALUE = /(?:^|[\s{,])["']?([A-Za-z_][A-Za-z0-9_.-]*)["']?[ \t]*:[ \t]*([|>][-+]?)?[ \t]*\r?\n([ \t]+)([^\n]*)/g;
// `<password>…</password>` and `<add key="ApiKey" value="…"/>`.
const XML_ELEMENT = /<([A-Za-z_][A-Za-z0-9_.:-]*)(?:\s[^<>]*)?>([^<]{1,4096})<\/\1>/g;
const XML_KEY_VALUE = /\b(?:key|name)\s*=\s*"([^"]*)"\s+value\s*=\s*"([^"]*)"/gi;
// `?token=…`, `&api_key=…`, `#access_token=…` in URLs.
const URL_QUERY_PARAMETER = /[?&;#]([A-Za-z_][A-Za-z0-9_.-]*)=([^&#\s"'<>]+)/g;
const URL_QUERY_SECRET_NAMES = new Set(["key", "sig", "auth"]);
// `password Zq7x…` / `set password Zq7x…`: a name, whitespace, then the value (not consumed).
const SPACE_SEPARATED = /(?<=^|[\s;&|(:])([A-Za-z_][A-Za-z0-9_-]*)[ \t]+(?=([^\s;&|'"`=:]+))/g;
// A secret-named assignment from a variable: `password=$x` / `PASSWORD="${x}"`.
const VARIABLE_REFERENCE = /(?:^|[\s;&|("'])(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=["']?\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?["']?/g;

const NOT_A_VALUE = /^(?:true|false|null|nil|none|undefined|string|number|boolean|any|unknown|required|optional|changeme|redacted|example|placeholder)$/i;

// Terminal escape sequences: CSI, OSC (BEL or ST terminated) and two-character escapes.
// eslint-disable-next-line no-control-regex
const TERMINAL_ESCAPE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/y;
const ZERO_WIDTH = /[​-‍⁠﻿­]/;
// Cyrillic and Greek letters that look like Latin ones, read as those Latin letters.
const CONFUSABLES: Record<string, string> = Object.fromEntries(
  [
    ["а", "a"], ["е", "e"], ["о", "o"], ["р", "p"], ["с", "c"], ["у", "y"],
    ["х", "x"], ["і", "i"], ["ѕ", "s"], ["ј", "j"], ["ԁ", "d"], ["һ", "h"],
    ["ӏ", "l"], ["А", "A"], ["В", "B"], ["Е", "E"], ["К", "K"], ["М", "M"],
    ["Н", "H"], ["О", "O"], ["Р", "P"], ["С", "C"], ["Т", "T"], ["Х", "X"],
    ["Ѕ", "S"], ["І", "I"], ["ο", "o"], ["α", "a"], ["ε", "e"], ["ι", "i"],
    ["κ", "k"], ["ν", "v"], ["ρ", "p"], ["τ", "t"], ["υ", "u"], ["χ", "x"],
    ["Ο", "O"], ["Α", "A"], ["Β", "B"], ["Ε", "E"], ["Ζ", "Z"], ["Η", "H"],
    ["Ι", "I"], ["Κ", "K"], ["Μ", "M"], ["Ν", "N"], ["Ρ", "P"], ["Τ", "T"],
    ["Υ", "Y"], ["Χ", "X"],
  ],
);

interface NormalizedView {
  view: string;
  /** Original index of each view character; `map[view.length]` is the original length. */
  map: number[];
}

function normalizeForDetection(text: string): NormalizedView {
  let view = "";
  const map: number[] = [];
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    if (char === "\u001b") {
      TERMINAL_ESCAPE.lastIndex = index;
      const match = TERMINAL_ESCAPE.exec(text);
      if (match) {
        index += match[0].length;
        continue;
      }
    }
    if (ZERO_WIDTH.test(char)) {
      index += 1;
      continue;
    }
    // A URL-encoded `=` (`token%3D…`) reads as `=`.
    if (char === "%" && text[index + 1] === "3" && (text[index + 2] === "D" || text[index + 2] === "d")) {
      view += "=";
      map.push(index);
      index += 3;
      continue;
    }
    const code = char.charCodeAt(0);
    if (code >= 0xff01 && code <= 0xff5e) view += String.fromCharCode(code - 0xfee0);
    else if (code === 0x3000) view += " ";
    else view += CONFUSABLES[char] ?? char;
    map.push(index);
    index += 1;
  }
  map.push(text.length);
  return { view, map };
}

/** Display secret names: the privacy filter's names plus `…_pass`, `…_pwd`, `…_pat`, `secret_key_base`. */
function isDisplaySecretName(name: string): boolean {
  if (isSecretName(name)) return true;
  const words = name.split(/[^A-Za-z0-9]+/).filter(Boolean);
  const last = words[words.length - 1]?.toLowerCase();
  if (last && ["pass", "pwd", "pw", "pat"].includes(last)) return true;
  return name.replace(/[^A-Za-z0-9]/g, "").toLowerCase().endsWith("secretkeybase");
}

function isDisplaySecretValue(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 6) return false;
  if (/^\$|^%[A-Za-z_]+%$|^<.*>$|^\{\{.*\}\}$|^\[[A-Z]{2,12}_\d{1,6}\]$/.test(trimmed)) return false;
  if (/^[*x.•-]+$/i.test(trimmed) || NOT_A_VALUE.test(trimmed)) return false;
  return true;
}

/** A bare value that reads as code: a call, an index, a member access chain or a plain identifier. */
function isCodeExpression(value: string): boolean {
  if (/[()[\]{}]/.test(value)) return true;
  if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(value)) return true;
  return /^[A-Za-z_$][\w$]*$/.test(value) && !/\d/.test(value);
}

/** `name: value`: any value except code (`password: z.string()`, `secret: string`, `apiKey: options.apiKey`). */
function isNamedColonLiteral(value: string): boolean {
  return !isCodeExpression(value) && isDisplaySecretValue(value);
}

/**
 * After a spaced `=` (code and config), only a literal is a value: a quoted string, or a bare
 * token-like run that looks random. A call, an index, a member access chain or a plain identifier
 * (`createToken(user)`, `request.form[…]`, `process.env.API_KEY`, `password_hash`) is code.
 */
function isSpacedAssignmentLiteral(value: string): boolean {
  const quoted = stripQuotes(value);
  if (quoted !== value) return isDisplaySecretValue(quoted);
  return !isCodeExpression(value) && looksLikeSecretLiteral(value);
}

/** `Authorization: Digest …, response="…"`: the response hash proves the password. */
function digestResponseSpans(text: string): Span[] {
  const spans: Span[] = [];
  for (const header of text.matchAll(/\bDigest[ \t]+([^\r\n]*)/g)) {
    const base = (header.index ?? 0) + header[0].length - header[1]!.length;
    for (const field of header[1]!.matchAll(/\b(response)="([^"]*)"/g)) {
      const value = field[2]!;
      if (!value) continue;
      const start = base + (field.index ?? 0) + field[0].length - value.length - 1;
      spans.push({ start, end: start + value.length });
    }
  }
  return spans;
}

function stripQuotes(value: string): string {
  if (value.length >= 3 && value.startsWith("$'") && value.endsWith("'")) return value.slice(2, -1);
  const first = value[0];
  return value.length >= 2 && (first === '"' || first === "'" || first === "`") && value.endsWith(first)
    ? value.slice(1, -1)
    : value;
}

function valueSpan(matchIndex: number, full: string, value: string): Span | null {
  const offset = full.lastIndexOf(value);
  if (offset < 0) return null;
  let start = matchIndex + offset;
  let end = start + value.length;
  const inner = stripQuotes(value);
  if (inner !== value) {
    start += value.length - inner.length - 1;
    end -= 1;
  }
  return end > start ? { start, end } : null;
}

function namedValueSpans(
  text: string,
  pattern: RegExp,
  nameGroup = 1,
  valueGroup = 2,
  accept: (value: string) => boolean = (value) => isDisplaySecretValue(stripQuotes(value)),
): Span[] {
  const spans: Span[] = [];
  for (const match of text.matchAll(pattern)) {
    const name = match[nameGroup] ?? "";
    const value = match[valueGroup] ?? "";
    if (!isDisplaySecretName(name) || !accept(value)) continue;
    const span = valueSpan(match.index ?? 0, match[0], value);
    if (span) spans.push(span);
  }
  return spans;
}

function urlQuerySpans(text: string): Span[] {
  const spans: Span[] = [];
  for (const match of text.matchAll(URL_QUERY_PARAMETER)) {
    const name = match[1]!;
    const value = match[2]!;
    const lower = name.toLowerCase();
    if (!isDisplaySecretName(name) && !URL_QUERY_SECRET_NAMES.has(lower) && !lower.endsWith("signature")) continue;
    if (!isDisplaySecretValue(value)) continue;
    const start = (match.index ?? 0) + match[0].length - value.length;
    spans.push({ start, end: start + value.length });
  }
  return spans;
}

function spaceSeparatedSpans(text: string): Span[] {
  const spans: Span[] = [];
  for (const match of text.matchAll(SPACE_SEPARATED)) {
    const name = match[1]!;
    const value = match[2]!;
    if (!isDisplaySecretName(name) || !looksLikeSecretLiteral(value)) continue;
    const start = (match.index ?? 0) + match[0].length;
    spans.push({ start, end: start + value.length });
  }
  return spans;
}

/** YAML/JSON values on the line(s) after a secret-named key; a block scalar masks every indented line. */
function nextLineValueSpans(text: string): Span[] {
  const spans: Span[] = [];
  for (const match of text.matchAll(NEXT_LINE_VALUE)) {
    const name = match[1]!;
    if (!isDisplaySecretName(name)) continue;
    const block = Boolean(match[2]);
    const indent = match[3]!;
    const line = match[4]!.replace(/[ \t,]+$/, "");
    const lineStart = (match.index ?? 0) + match[0].length - match[4]!.length;
    if (block) {
      let end = lineStart + match[4]!.length;
      while (text.startsWith(`\n${indent}`, end)) {
        const nextEnd = text.indexOf("\n", end + 1);
        end = nextEnd < 0 ? text.length : nextEnd;
      }
      if (end > lineStart) spans.push({ start: lineStart, end });
      continue;
    }
    if (!isDisplaySecretValue(stripQuotes(line))) continue;
    const span = valueSpan(lineStart, line, line);
    if (span) spans.push(span);
  }
  return spans;
}

function xmlSpans(text: string): Span[] {
  const spans: Span[] = [];
  for (const match of text.matchAll(XML_ELEMENT)) {
    const value = match[2]!;
    if (!isDisplaySecretName(match[1]!.replace(/^.*:/, "")) || !isDisplaySecretValue(value)) continue;
    const start = (match.index ?? 0) + match[0].indexOf(`>${value}<`) + 1;
    spans.push({ start, end: start + value.length });
  }
  for (const match of text.matchAll(XML_KEY_VALUE)) {
    const value = match[2]!;
    if (!isDisplaySecretName(match[1]!) || !isDisplaySecretValue(value)) continue;
    const start = (match.index ?? 0) + match[0].length - value.length - 1;
    spans.push({ start, end: start + value.length });
  }
  return spans;
}

/** `x="…" password=$x`: the variable a secret-named assignment reads is masked where it is set. */
function referencedVariableSpans(text: string): Span[] {
  const referenced = new Set<string>();
  for (const match of text.matchAll(VARIABLE_REFERENCE)) {
    if (isDisplaySecretName(match[1]!)) referenced.add(match[2]!);
  }
  if (referenced.size === 0) return [];
  const spans: Span[] = [];
  for (const match of text.matchAll(SHELL_ASSIGNMENT)) {
    const value = match[2] ?? "";
    if (!referenced.has(match[1]!) || !isDisplaySecretValue(stripQuotes(value))) continue;
    const span = valueSpan(match.index ?? 0, match[0], value);
    if (span) spans.push(span);
  }
  return spans;
}

/**
 * The shared detector reads an unquoted `.env` value up to whitespace, so in a shell line
 * `PASSWORD=value;echo hi` it would take `value;echo`. A value that runs over a shell separator
 * followed by a command word, with a space after it, is cut at the separator.
 */
function clipAtShellSeparator(text: string, span: Span): Span {
  const value = text.slice(span.start, span.end);
  const next = text[span.end];
  if (next !== " " && next !== "\t") return span;
  const separator = /;|&&|\|\|?/.exec(value);
  if (!separator || separator.index === 0) return span;
  const rest = value.slice(separator.index + separator[0].length);
  return /^[A-Za-z_][\w./-]*$/.test(rest) ? { start: span.start, end: span.start + separator.index } : span;
}

/** Replaces each detected secret value with {@link SECRET_DISPLAY_MASK}; names and the rest stay. */
export function maskSecretsForDisplay(text: string): MaskedDisplayText {
  if (!text) return { text, masked: 0 };
  const { view, map } = normalizeForDetection(text);
  const viewSpans: Span[] = [
    ...detectPrivacyFilterSpans(view, { categories: ["secret"] }).map((span) => clipAtShellSeparator(view, span)),
    ...namedValueSpans(view, SHELL_ASSIGNMENT),
    ...namedValueSpans(view, SPACED_ASSIGNMENT, 1, 2, isSpacedAssignmentLiteral),
    ...namedValueSpans(view, QUOTED_ARGUMENT_ASSIGNMENT, 2, 3),
    ...namedValueSpans(view, SECRET_FLAG),
    ...namedValueSpans(view, NAMED_COLON_VALUE, 1, 2, isNamedColonLiteral),
    ...digestResponseSpans(view),
    ...namedValueSpans(view, HASH_ROCKET),
    ...nextLineValueSpans(view),
    ...xmlSpans(view),
    ...urlQuerySpans(view),
    ...shellCommandPasswordSpans(view),
    ...cookieValueSpans(view),
    ...spaceSeparatedSpans(view),
    ...referencedVariableSpans(view),
  ];
  if (viewSpans.length === 0) return { text, masked: 0 };
  // Back to original offsets: from the first original character to just after the last one.
  const found = viewSpans
    .filter((span) => span.end > span.start)
    .map((span) => ({ start: map[span.start]!, end: map[span.end - 1]! + 1 }));
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  let result = "";
  let cursor = 0;
  let masked = 0;
  for (const span of found) {
    if (span.start < cursor) {
      // Overlaps the previous masked value: extend it instead of masking twice.
      if (span.end > cursor) cursor = span.end;
      continue;
    }
    result += text.slice(cursor, span.start) + SECRET_DISPLAY_MASK;
    cursor = span.end;
    masked += 1;
  }
  return { text: result + text.slice(cursor), masked };
}

/** The text to show: masked unless the user revealed it. */
export function secretDisplayText(text: string, revealed: boolean): string {
  return revealed ? text : maskSecretsForDisplay(text).text;
}
