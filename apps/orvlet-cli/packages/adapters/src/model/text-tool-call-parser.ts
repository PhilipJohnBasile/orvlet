// Parses tool calls out of a model reply for the text protocol (specs/local-model-agent-aids.md
// "Tool calling"). Pure functions.

import { markIncompleteRepairedToolInput } from "@orvlet/contracts";
import { CALL_CLOSE, CALL_OPEN, RESULT_OPEN_PREFIX } from "./text-tool-calls.js";
import { parseQwenXmlFunctionBlocks, recoverQwenXmlToolCalls } from "./xml-tool-call-recovery.js";

export interface ParsedTextToolCall {
  readonly name: string;
  readonly input: Record<string, unknown>;
}

export type TextToolCallParse =
  | { readonly kind: "none"; readonly text: string }
  | { readonly kind: "calls"; readonly text: string; readonly calls: readonly ParsedTextToolCall[] }
  | { readonly kind: "invalid"; readonly text: string; readonly reason: string };

/**
 * Only the explicit protocol starts a call: a `<tool_call>` block or a fence labeled `tool_call`
 * (or `tool`). JSON in prose, in a bare reply or in a fence of any other language is ordinary text,
 * even when it has a `"name"` that matches a tool (a launch configuration named "Debug").
 */
const MARKER_PATTERN = /<tool_call|<function=|```tool(?:_call)?\b/;
const TOOL_FENCE_LABELS = new Set(["tool_call", "tool"]);

/** Index of the first text that may start a tool call, or -1. Streaming holds text back from here. */
export function findTextToolCallMarker(text: string): number {
  const match = MARKER_PATTERN.exec(text);
  return match ? match.index : -1;
}

/**
 * Length of a trailing fragment that could grow into a marker (`<tool_c`, `<funct`, a backtick).
 * Streaming holds it back until the next delta decides.
 */
export function partialTextToolCallMarkerLength(text: string): number {
  const tail = text.slice(-24);
  for (let index = 0; index < tail.length; index += 1) {
    const candidate = tail.slice(index);
    const first = candidate[0];
    if (first !== "<" && first !== "`") continue;
    if (couldBecomeMarker(candidate)) return candidate.length;
  }
  return 0;
}

function couldBecomeMarker(candidate: string): boolean {
  if (candidate[0] === "<") {
    return "<tool_call".startsWith(candidate) || "<function=".startsWith(candidate);
  }
  if (candidate[0] === "`") return "```tool_call".startsWith(candidate);
  return false;
}

interface Segment {
  readonly start: number;
  readonly end: number;
  readonly body: string;
  /** A tagged block or a fence labeled for tools: unparseable content is an invalid call. */
  readonly explicit: boolean;
}

/**
 * Extracts tool calls from a reply. `toolNames` are the offered tools; a name is matched
 * case-insensitively and returned in its offered spelling. `callableNames` are further names the
 * runtime's offered-tools gate allows without a definition in the request (deferred tools ToolSearch
 * can load, specs/provider-neutral-models.md "Tool search"); they are accepted but not listed in
 * the correction for an unknown name. The executor's gate stays the authority on what runs.
 */
export function parseTextToolCalls(
  rawText: string,
  toolNames: readonly string[],
  callableNames: readonly string[] = [],
): TextToolCallParse {
  let text = rawText;
  const firstMarker = findTextToolCallMarker(text);
  if (firstMarker >= 0) {
    // A model sometimes goes on to invent the result; nothing from there on is real.
    const invented = indexOutsideJsonStrings(text, RESULT_OPEN_PREFIX, firstMarker);
    if (invented >= 0) text = text.slice(0, invented);
  }
  const segments = findSegments(text);
  const calls: ParsedTextToolCall[] = [];
  const kept: string[] = [];
  let cursor = 0;
  for (const segment of segments) {
    const outcome = interpretSegment(segment, toolNames, callableNames);
    if (outcome.kind === "text") continue;
    if (outcome.kind === "invalid") {
      return { kind: "invalid", text: rawText.trim(), reason: outcome.reason };
    }
    kept.push(text.slice(cursor, segment.start));
    cursor = segment.end;
    calls.push(...outcome.calls);
  }
  if (calls.length === 0) {
    const recoveredXml = recoverQwenXmlToolCalls(text, toolNames, callableNames);
    if (recoveredXml.kind === "calls") {
      return { kind: "calls", text: recoveredXml.text, calls: recoveredXml.calls };
    }
    return { kind: "none", text: rawText };
  }
  // Text after the last call is dropped: the model was told to stop there, and what small models
  // write next is an invented outcome ("the file has been edited") that has not happened.
  const visible = kept
    .join("")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { kind: "calls", text: visible, calls };
}

function findSegments(text: string): Segment[] {
  const segments: Segment[] = [];
  // Fenced code in another language is quoted code, never a call, even when it shows the protocol.
  const codeFences: Array<{ start: number; end: number }> = [];
  const fence = /```([\w-]*)[^\n]*\n([\s\S]*?)```/g;
  for (let match = fence.exec(text); match; match = fence.exec(text)) {
    const label = (match[1] ?? "").toLowerCase();
    const start = match.index;
    const end = match.index + match[0].length;
    if (TOOL_FENCE_LABELS.has(label)) {
      segments.push({ start, end, body: match[2] ?? "", explicit: true });
    } else if (label !== "") {
      codeFences.push({ start, end });
    }
  }
  const covered = (index: number) =>
    segments.some((s) => index >= s.start && index < s.end) ||
    codeFences.some((f) => index >= f.start && index < f.end);

  let searchFrom = 0;
  while (true) {
    const start = text.indexOf(CALL_OPEN, searchFrom);
    if (start < 0) break;
    if (covered(start)) {
      searchFrom = start + CALL_OPEN.length;
      continue;
    }
    const bodyStart = start + CALL_OPEN.length;
    // A tag inside a JSON string (a Write of a file that quotes this protocol) is content.
    const close = indexOutsideJsonStrings(text, CALL_CLOSE, bodyStart);
    const nextOpen = indexOutsideJsonStrings(text, CALL_OPEN, bodyStart);
    const bodyEnd =
      close >= 0 && (nextOpen < 0 || close < nextOpen) ? close : nextOpen >= 0 ? nextOpen : text.length;
    const end = bodyEnd === close ? close + CALL_CLOSE.length : bodyEnd;
    segments.push({ start, end, body: stripFence(text.slice(bodyStart, bodyEnd)), explicit: true });
    searchFrom = end;
  }
  return segments.sort((a, b) => a.start - b.start);
}

type SegmentOutcome =
  | { kind: "text" }
  | { kind: "calls"; calls: ParsedTextToolCall[] }
  | { kind: "invalid"; reason: string };

function interpretSegment(
  segment: Segment,
  toolNames: readonly string[],
  callableNames: readonly string[],
): SegmentOutcome {
  const body = segment.body.trim();
  const looksLikeCall = segment.explicit;
  if (body.length === 0) {
    return segment.explicit ? { kind: "invalid", reason: "the tool call block is empty." } : { kind: "text" };
  }
  if (body.startsWith("<function=")) {
    const xmlCalls = parseQwenXmlFunctionBlocks(body, toolNames, callableNames);
    if (xmlCalls && xmlCalls.length > 0) {
      return { kind: "calls", calls: xmlCalls };
    }
    return looksLikeCall
      ? { kind: "invalid", reason: "the XML tool call block is malformed or names an unknown tool." }
      : { kind: "text" };
  }
  const value = parseJsonTolerant(body);
  if (value === undefined) {
    return looksLikeCall
      ? { kind: "invalid", reason: "the tool call is not valid JSON." }
      : { kind: "text" };
  }
  const items = Array.isArray(value) ? value : [value];
  const calls: ParsedTextToolCall[] = [];
  for (const item of items) {
    const record = asRecord(item);
    const functionRecord = asRecord(record?.function);
    const rawName = record?.name ?? record?.tool ?? record?.tool_name ?? functionRecord?.name;
    if (!record || typeof rawName !== "string" || rawName.trim() === "") {
      if (!looksLikeCall) return { kind: "text" };
      return { kind: "invalid", reason: 'the tool call has no "name".' };
    }
    const name = resolveToolName(rawName, toolNames) ?? resolveToolName(rawName, callableNames);
    if (!name) {
      if (!looksLikeCall) return { kind: "text" };
      return {
        kind: "invalid",
        reason: `there is no tool named "${rawName.trim()}". Available tools: ${toolNames.join(", ")}.`,
      };
    }
    let args: unknown =
      record.arguments ?? record.input ?? record.parameters ?? record.args ?? functionRecord?.arguments;
    if (args === undefined) {
      const { name: _n, tool: _t, tool_name: _tn, function: _f, ...rest } = record;
      args = rest;
    }
    if (typeof args === "string") {
      const parsed = args.trim() === "" ? {} : parseJsonTolerant(args);
      if (parsed === undefined) {
        return { kind: "invalid", reason: `the arguments of ${name} are not valid JSON.` };
      }
      args = parsed;
    }
    const input = asRecord(args);
    if (!input) {
      return { kind: "invalid", reason: `the arguments of ${name} must be a JSON object.` };
    }
    calls.push({ name, input });
  }
  return calls.length === 0 ? { kind: "text" } : { kind: "calls", calls };
}

function resolveToolName(rawName: string, toolNames: readonly string[]): string | undefined {
  const name = rawName.trim();
  if (toolNames.includes(name)) return name;
  const lower = name.toLowerCase();
  return toolNames.find((candidate) => candidate.toLowerCase() === lower);
}

function stripFence(body: string): string {
  const match = /^\s*```[\w-]*[^\n]*\n([\s\S]*?)```\s*$/.exec(body);
  return match ? (match[1] ?? "") : body;
}

/**
 * Index of the first `needle` at or after `from` that is not inside a JSON string of an object
 * (tracked from `from`, so `from` must not be inside a string), or -1.
 */
export function indexOutsideJsonStrings(text: string, needle: string, from = 0): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = from; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === needle[0] && text.startsWith(needle, index)) return index;
    if (char === "{") depth += 1;
    else if (char === "}") depth = Math.max(0, depth - 1);
    else if (char === '"' && depth > 0) inString = true;
  }
  return -1;
}

/** JSON.parse with repairs for common model slips: trailing commas, raw newlines and stray backslashes in strings. */
export function parseJsonTolerant(source: string): unknown {
  try {
    return JSON.parse(source);
  } catch {
    // Fall through to deterministic repair.
  }
  const repaired = repairJsonWithMeta(source);
  try {
    const parsed: unknown = JSON.parse(repaired.text);
    if (
      parsed &&
      typeof parsed === "object" &&
      (repaired.closedUnterminatedString || repaired.closedOpenContainers > 0)
    ) {
      markIncompleteRepairedToolInput(parsed, {
        rawLength: source.length,
        closedUnterminatedString: repaired.closedUnterminatedString,
        closedOpenContainers: repaired.closedOpenContainers,
      });
    }
    return parsed;
  } catch {
    return undefined;
  }
}

/**
 * Repairs the slips small models make in JSON: raw newlines and stray backslashes in strings,
 * trailing commas, closing braces or brackets left out at the end, and stray extra closers.
 */
function repairJsonWithMeta(source: string): {
  text: string;
  closedUnterminatedString: boolean;
  closedOpenContainers: number;
} {
  let result = "";
  let inString = false;
  const open: string[] = [];
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!;
    if (inString) {
      if (char === "\\") {
        const next = source[index + 1];
        if (next !== undefined && '"\\/bfnrtu'.includes(next)) {
          result += char + next;
          index += 1;
        } else {
          result += "\\\\";
        }
        continue;
      }
      if (char === '"') inString = false;
      if (char === "\n") result += "\\n";
      else if (char === "\r") result += "\\r";
      else if (char === "\t") result += "\\t";
      else result += char;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{" || char === "[") open.push(char === "{" ? "}" : "]");
    else if (char === "}" || char === "]") {
      if (open.at(-1) !== char) continue;
      open.pop();
      result = result.replace(/,\s*$/, "");
    }
    result += char;
  }
  const closedUnterminatedString = inString;
  if (inString) result += '"';
  result = result.replace(/,\s*$/, "");
  const closedOpenContainers = open.length;
  while (open.length > 0) result += open.pop();
  return { text: result, closedUnterminatedString, closedOpenContainers };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
