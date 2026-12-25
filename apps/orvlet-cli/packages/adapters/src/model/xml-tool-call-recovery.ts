// Clean-room Qwen XML tool-call recovery (`specs/qwen-execution-hardening.md`).
// Recovers `<function=NAME><parameter=KEY>VALUE</parameter></function>` frames with XML entity
// decoding (`&amp;` last), single delimiting newline stripping, and turn-anatomy false-positive guards.

export interface RecoveredXmlToolCall {
  readonly name: string;
  readonly input: Record<string, unknown>;
}

export interface XmlToolCallRecoveryResult {
  readonly kind: "none" | "calls";
  readonly text: string;
  readonly calls: readonly RecoveredXmlToolCall[];
}

interface Span {
  readonly start: number;
  readonly end: number;
}

export interface TurnAnatomy {
  readonly excludedSpans: readonly Span[];
  readonly totalLength: number;
}

const FUNCTION_OPEN = "<function=";
const FUNCTION_CLOSE = "</function>";
const PARAMETER_OPEN = "<parameter=";
const PARAMETER_CLOSE = "</parameter>";
const TOOL_CALL_OPEN = "<tool_call>";
const TOOL_CALL_CLOSE = "</tool_call>";
const BARE_PROSE_VETO_RATIO = 0.8;

/** Decodes standard XML entities, decoding `&amp;` last so `&amp;lt;` becomes `&lt;`, never `<`. */
export function decodeXmlEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

/**
 * Strips at most one `\r?\n` immediately after `<parameter=KEY>` and at most one `\r?\n`
 * immediately before `</parameter>`, preserving intentional leading indentation and blank lines.
 */
export function stripDelimitingNewlines(value: string): string {
  let out = value;
  if (out.startsWith("\r\n")) out = out.slice(2);
  else if (out.startsWith("\n")) out = out.slice(1);
  if (out.endsWith("\r\n")) out = out.slice(0, -2);
  else if (out.endsWith("\n")) out = out.slice(0, -1);
  return out;
}

/**
 * Finds regions in assistant text where `<function=...>` syntax represents quoted documentation
 * or code rather than an executable tool call: non-tool Markdown code fences, HTML comments,
 * `<example>` blocks, and CommonMark 4-space indented code blocks.
 */
export function deriveTurnAnatomy(text: string): TurnAnatomy {
  const excluded: Span[] = [];
  const fencePattern = /^([ \t]{0,3})(```+|~~~+)([\w-]*)[^\n]*\n[\s\S]*?^\1\2[ \t]*$/gm;
  for (let match = fencePattern.exec(text); match; match = fencePattern.exec(text)) {
    const label = (match[3] ?? "").toLowerCase();
    if (label === "tool_call" || label === "tool") continue;
    excluded.push({ start: match.index, end: match.index + match[0].length });
  }
  const commentPattern = /<!--[\s\S]*?-->/g;
  for (let match = commentPattern.exec(text); match; match = commentPattern.exec(text)) {
    excluded.push({ start: match.index, end: match.index + match[0].length });
  }
  const examplePattern = /<example\b[^>]*>[\s\S]*?<\/example>/gi;
  for (let match = examplePattern.exec(text); match; match = examplePattern.exec(text)) {
    excluded.push({ start: match.index, end: match.index + match[0].length });
  }
  collectIndentedCodeBlocks(text, excluded);
  excluded.sort((a, b) => a.start - b.start);
  return { excludedSpans: excluded, totalLength: text.length };
}

function collectIndentedCodeBlocks(text: string, out: Span[]): void {
  let offset = 0;
  let blockStart = -1;
  let prevBlankOrStart = true;
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const lineStart = offset;
    const lineEnd = offset + line.length;
    offset = lineEnd + 1;
    const isBlank = line.trim().length === 0;
    const isIndented = /^(?: {4}|\t)/.test(line);
    if (blockStart >= 0) {
      if (isIndented || isBlank) continue;
      out.push({ start: blockStart, end: lineStart });
      blockStart = -1;
    } else if (prevBlankOrStart && isIndented) {
      blockStart = lineStart;
    }
    prevBlankOrStart = isBlank;
  }
  if (blockStart >= 0) {
    out.push({ start: blockStart, end: text.length });
  }
}

function isExcludedIndex(index: number, spans: readonly Span[]): boolean {
  for (const span of spans) {
    if (index < span.start) return false;
    if (index >= span.start && index < span.end) return true;
  }
  return false;
}

/** Parses one `<function=NAME>...</function>` block (or multiple sequential blocks in one body). */
export function parseQwenXmlFunctionBlocks(
  body: string,
  toolNames: readonly string[],
  callableNames: readonly string[] = [],
): RecoveredXmlToolCall[] | undefined {
  const calls: RecoveredXmlToolCall[] = [];
  let cursor = 0;
  while (cursor < body.length) {
    while (cursor < body.length && /\s/.test(body[cursor]!)) cursor += 1;
    if (cursor >= body.length) break;
    if (!body.startsWith(FUNCTION_OPEN, cursor)) return undefined;
    const parsed = parseSingleFunctionAt(body, cursor, toolNames, callableNames);
    if (!parsed) return undefined;
    calls.push(parsed.call);
    cursor = parsed.end;
  }
  return calls.length > 0 ? calls : undefined;
}

function parseSingleFunctionAt(
  text: string,
  start: number,
  toolNames: readonly string[],
  callableNames: readonly string[],
): { call: RecoveredXmlToolCall; end: number } | undefined {
  if (!text.startsWith(FUNCTION_OPEN, start)) return undefined;
  const nameStart = start + FUNCTION_OPEN.length;
  const nameEnd = text.indexOf(">", nameStart);
  if (nameEnd < 0) return undefined;
  const rawName = text.slice(nameStart, nameEnd).trim();
  if (rawName.length === 0 || /\s/.test(rawName)) return undefined;
  const resolvedName = resolveName(rawName, toolNames) ?? resolveName(rawName, callableNames);
  if (!resolvedName) return undefined;

  let cursor = nameEnd + 1;
  const input: Record<string, unknown> = {};
  while (cursor < text.length) {
    while (cursor < text.length && /\s/.test(text[cursor]!)) cursor += 1;
    if (text.startsWith(FUNCTION_CLOSE, cursor)) {
      return {
        call: { name: resolvedName, input },
        end: cursor + FUNCTION_CLOSE.length,
      };
    }
    if (!text.startsWith(PARAMETER_OPEN, cursor)) return undefined;
    const keyStart = cursor + PARAMETER_OPEN.length;
    const keyEnd = text.indexOf(">", keyStart);
    if (keyEnd < 0) return undefined;
    const key = text.slice(keyStart, keyEnd).trim();
    if (key.length === 0 || /\s/.test(key)) return undefined;
    const valueStart = keyEnd + 1;
    const valueEnd = text.indexOf(PARAMETER_CLOSE, valueStart);
    if (valueEnd < 0) return undefined;
    const rawValue = text.slice(valueStart, valueEnd);
    const decoded = decodeXmlEntities(stripDelimitingNewlines(rawValue));
    input[key] = coerceXmlParameterValue(decoded);
    cursor = valueEnd + PARAMETER_CLOSE.length;
  }
  return undefined;
}

function coerceXmlParameterValue(value: string): unknown {
  const trimmed = value.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null") return null;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(trimmed) && value === trimmed) {
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return value;
}

function resolveName(rawName: string, names: readonly string[]): string | undefined {
  if (names.includes(rawName)) return rawName;
  const lower = rawName.toLowerCase();
  return names.find((candidate) => candidate.toLowerCase() === lower);
}

/**
 * Recovers Qwen XML tool calls from raw assistant text (both `<tool_call>`-wrapped and bare
 * `<function=NAME>` calls), applying anatomy exclusion guards and the 80% prose-dominance veto
 * for unwrapped bare calls.
 */
export function recoverQwenXmlToolCalls(
  rawText: string,
  toolNames: readonly string[],
  callableNames: readonly string[] = [],
): XmlToolCallRecoveryResult {
  if (!rawText.includes(FUNCTION_OPEN)) {
    return { kind: "none", text: rawText, calls: [] };
  }
  const anatomy = deriveTurnAnatomy(rawText);
  const matches: Array<{ start: number; end: number; wrapped: boolean; call: RecoveredXmlToolCall }> = [];
  let searchFrom = 0;

  while (searchFrom < rawText.length) {
    const fnIndex = rawText.indexOf(FUNCTION_OPEN, searchFrom);
    if (fnIndex < 0) break;
    if (isExcludedIndex(fnIndex, anatomy.excludedSpans)) {
      searchFrom = fnIndex + FUNCTION_OPEN.length;
      continue;
    }
    const parsed = parseSingleFunctionAt(rawText, fnIndex, toolNames, callableNames);
    if (!parsed) {
      searchFrom = fnIndex + FUNCTION_OPEN.length;
      continue;
    }
    const wrapper = expandToolCallWrapper(rawText, fnIndex, parsed.end);
    matches.push({
      start: wrapper.start,
      end: wrapper.end,
      wrapped: wrapper.wrapped,
      call: parsed.call,
    });
    searchFrom = wrapper.end;
  }

  if (matches.length === 0) {
    return { kind: "none", text: rawText, calls: [] };
  }

  const hasWrapped = matches.some((item) => item.wrapped);
  const kept: string[] = [];
  let cursor = 0;
  for (const item of matches) {
    kept.push(rawText.slice(cursor, item.start));
    cursor = item.end;
  }
  const trailing = rawText.slice(cursor);
  const proseLength = (kept.join("") + trailing).trim().length;
  const totalNonWs = rawText.trim().length;
  if (!hasWrapped && totalNonWs > 0 && proseLength / totalNonWs > BARE_PROSE_VETO_RATIO) {
    return { kind: "none", text: rawText, calls: [] };
  }

  const visible = kept
    .join("")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return {
    kind: "calls",
    text: visible,
    calls: matches.map((item) => item.call),
  };
}

function expandToolCallWrapper(
  text: string,
  fnStart: number,
  fnEnd: number,
): { start: number; end: number; wrapped: boolean } {
  const before = text.slice(0, fnStart).trimEnd();
  const afterTrimmedLen = text.slice(fnEnd).length - text.slice(fnEnd).trimStart().length;
  const afterStart = fnEnd + afterTrimmedLen;
  if (before.endsWith(TOOL_CALL_OPEN) && text.startsWith(TOOL_CALL_CLOSE, afterStart)) {
    return {
      start: before.length - TOOL_CALL_OPEN.length,
      end: afterStart + TOOL_CALL_CLOSE.length,
      wrapped: true,
    };
  }
  return { start: fnStart, end: fnEnd, wrapped: false };
}
