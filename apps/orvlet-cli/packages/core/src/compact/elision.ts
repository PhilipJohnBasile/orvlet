import { modelMessageContentToText, type ModelMessageContent } from "@orvlet/contracts";

// Rule-based elision of old tool output before clearing or summarizing
// (specs/model-context-compaction.md, "Rule-based elision before clearing"). Pure and deterministic.

export const ELISION_MARKER_PREFIX = "[Elided:";
export const DEFAULT_ELISION_MAX_OUTPUT_CHARS = 6_000;
export const DEFAULT_ELISION_KEEP_EDGE_CHARS = 1_500;

const CHANGING_TOOLS: ReadonlySet<string> = new Set(["Edit", "Write", "NotebookEdit", "ApplyPatch", "HashlineEdit"]);
const REPEATABLE_TOOLS: ReadonlySet<string> = new Set(["Read", "Bash", "Grep", "Glob", "WebFetch"]);

export interface ElisionConfig {
  enabled?: boolean;
  maxOutputChars?: number;
  keepEdgeChars?: number;
}

export interface ElisionMessage {
  role: string;
  content: ModelMessageContent;
  isError?: boolean;
  toolCalls?: Array<{ id: string; input: unknown; name: string }>;
  toolCallId?: string;
  toolName?: string;
}

export interface ElisionStats {
  supersededToolCallIds: string[];
  repeatedToolCallIds: string[];
  trimmedToolCallIds: string[];
  charsSaved: number;
}

/** Elides eligible results in `messages` in place; eligible are the tool-result message indexes given. */
export function elideToolOutputs(
  messages: ElisionMessage[],
  eligible: readonly { index: number; toolCallId: string }[],
  config: ElisionConfig = {},
): ElisionStats {
  const stats: ElisionStats = { supersededToolCallIds: [], repeatedToolCallIds: [], trimmedToolCallIds: [], charsSaved: 0 };
  if (config.enabled === false) return stats;
  const calls = new Map<string, { name: string; input: unknown }>();
  for (const message of messages) {
    for (const call of message.toolCalls ?? []) calls.set(call.id, { name: call.name, input: call.input });
  }
  const results = messages.flatMap((message, index) =>
    message.role === "tool" && message.toolCallId && calls.has(message.toolCallId)
      ? [{ index, id: message.toolCallId, call: calls.get(message.toolCallId)!, ok: message.isError !== true }]
      : [],
  );
  const maxChars = Math.max(200, config.maxOutputChars ?? DEFAULT_ELISION_MAX_OUTPUT_CHARS);
  const edge = Math.max(50, Math.min(config.keepEdgeChars ?? DEFAULT_ELISION_KEEP_EDGE_CHARS, Math.floor(maxChars / 2)));
  const replace = (index: number, content: string, bucket: string[], id: string): void => {
    const before = textLength(messages[index]!.content);
    messages[index] = { ...messages[index]!, content };
    stats.charsSaved += Math.max(0, before - content.length);
    bucket.push(id);
  };

  for (const { index, toolCallId: id } of eligible) {
    const message = messages[index];
    const call = calls.get(id);
    if (!message || !call || message.role !== "tool" || message.isError === true) continue;
    if (typeof message.content !== "string" && !isTextBlocks(message.content)) continue;
    const text = modelMessageContentToText(message.content);
    if (text.startsWith(ELISION_MARKER_PREFIX)) continue;
    const later = results.filter((result) => result.index > index && result.ok);
    const path = pathOf(call.input);
    const changed = call.name === "Read" && path !== undefined
      ? later.find((result) => CHANGING_TOOLS.has(result.call.name) && pathOf(result.call.input) === path)
      : undefined;
    if (changed) {
      replace(index, `${ELISION_MARKER_PREFIX} superseded; ${path} was changed afterwards (tool call ${changed.id}). Read it again if you need the current content.]`, stats.supersededToolCallIds, id);
      continue;
    }
    const key = REPEATABLE_TOOLS.has(call.name) ? `${call.name}:${canonicalJson(call.input)}` : undefined;
    const again = key === undefined ? undefined : later.find((result) => `${result.call.name}:${canonicalJson(result.call.input)}` === key);
    if (again) {
      replace(index, `${ELISION_MARKER_PREFIX} repeated; the same call ran again later (tool call ${again.id}); see that result.]`, stats.repeatedToolCallIds, id);
      continue;
    }
    if (text.length > maxChars) {
      const dropped = text.length - 2 * edge;
      replace(index, `${text.slice(0, edge)}\n[... ${dropped} characters elided; run the call again to see all of it]\n${text.slice(text.length - edge)}`, stats.trimmedToolCallIds, id);
    }
  }
  return stats;
}

export function elisionTouched(stats: ElisionStats): number {
  return stats.supersededToolCallIds.length + stats.repeatedToolCallIds.length + stats.trimmedToolCallIds.length;
}

function isTextBlocks(content: ModelMessageContent): boolean {
  return Array.isArray(content) && content.every((block) => block && typeof block === "object" && block.type === "text");
}

function textLength(content: ModelMessageContent): number {
  return modelMessageContentToText(content).length;
}

function pathOf(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const record = input as Record<string, unknown>;
  const value = record.file_path ?? record.path ?? record.notebook_path;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
