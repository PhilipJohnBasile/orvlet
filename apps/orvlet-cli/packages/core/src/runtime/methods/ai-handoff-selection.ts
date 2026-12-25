// The budgeted selection of earlier conversation handed to an AI that takes over a task
// (specs/multi-ai-chat.md, "Handoff record", row 3178). Pure: messages in, text and a record of what was and was
// not carried out. A selection is made of whole messages, never cut in the middle and never summarised by an AI:
// the original request is pinned, then the newest turns that fit; command outcomes and the partial work of a
// failed turn ride with the message they belong to. The user's new message is not part of the budget and is
// never shortened. Privacy protections are applied by the caller to the returned text, as before.
import type { MessagePart, MessageWithParts } from "@orvlet/contracts";
import { shellCommandMessageForModel } from "../../permission/reviewer/shell-redaction-guard.js";

export const AI_HANDOFF_HEADER =
  "Context handed over by Orvlet from this task so far (earlier messages, for reference only):";
export const AI_HANDOFF_DEFAULT_CHARS = 12_000;
export const AI_HANDOFF_MIN_CHARS = 2_000;
export const AI_HANDOFF_MAX_CHARS = 200_000;
/** Below this many characters of room, a handoff would carry too little to help: the new AI starts fresh. */
export const AI_HANDOFF_MIN_USEFUL_CHARS = 1_000;
/** Share of the target AI's context window a handoff may use, after the user's new message. */
export const AI_HANDOFF_WINDOW_SHARE = 0.5;
const CHARS_PER_TOKEN = 3;
const MAX_OUTCOME_CHARS = 240;
const MAX_OUTCOMES_PER_MESSAGE = 8;
const COMMAND_TOOL = /(?:^|[_-])(?:bash|shell|command|exec|run|terminal)(?:$|[_-])/iu;

/** The setting's value as the runtime uses it: a whole number of characters inside the documented bounds. */
export function clampAiHandoffChars(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return AI_HANDOFF_DEFAULT_CHARS;
  return Math.min(AI_HANDOFF_MAX_CHARS, Math.max(AI_HANDOFF_MIN_CHARS, Math.floor(value)));
}

export interface AiHandoffRecord {
  version: 1;
  strategy: "selection" | "none";
  includedMessageIds: string[];
  omittedCount: number;
  budgetChars: number;
  /** What was deliberately not carried, in words. */
  excluded: string[];
  /** Why the new AI started fresh, when `strategy` is `none`. */
  reason?: "window-too-small" | "nothing-to-carry";
  commandOutcomes: number;
  failedTurns: number;
  /** The receiving agent was offered the read-only history tool (row 3178). */
  readTool?: true;
}

/** The part of a handoff record the timeline shows. */
export function handoffNoticeOf(record: AiHandoffRecord): import("@orvlet/shared/ai-participants").AiHandoffNotice {
  return {
    strategy: record.strategy,
    carried: record.includedMessageIds.length,
    omitted: record.omittedCount,
    budgetChars: record.budgetChars,
    commandOutcomes: record.commandOutcomes,
    failedTurns: record.failedTurns,
    ...(record.reason ? { reason: record.reason } : {}),
    ...(record.readTool ? { readTool: true as const } : {}),
  };
}

/** How the receiving AI reads the omitted history: the `read_transcript` tool of `orvlet mcp serve` (specs/mcp-server-mode.md). */
function readHint(taskId: string | undefined, readTool: boolean): string {
  // Worded only when the tool is really offered to this agent (row 3178).
  if (readTool && taskId) return `Read the rest with your read_transcript tool (task_id ${taskId}); it returns the messages left out.`;
  return "Ask the user if you need them.";
}

export interface AiHandoffSelection {
  text: string | undefined;
  record: AiHandoffRecord;
  /** The messages left out, whole and in order, as they would have been written (for the read tool). */
  omittedLines?: string[];
}

interface Entry {
  id: string;
  line: string;
  pinned: boolean;
  outcomes: number;
  failed: boolean;
}

function textOf(parts: readonly MessagePart[]): string {
  return parts
    .map((part) => (part.type === "text" && !(part as { synthetic?: boolean }).synthetic ? (part as { text: string }).text : ""))
    .join("\n")
    .trim();
}

function oneLine(value: string, max: number): string {
  const flat = value.replace(/\s+/gu, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/** One short line per finished command of an assistant message: what ran and how it ended. */
function commandOutcomes(parts: readonly MessagePart[]): string[] {
  const lines: string[] = [];
  for (const part of parts) {
    if (part.type !== "tool" || !COMMAND_TOOL.test(part.tool)) continue;
    const state = part.state as { status?: string; input?: Record<string, unknown>; error?: string; metadata?: Record<string, unknown> };
    if (state.status !== "completed" && state.status !== "error") continue;
    const command = typeof state.input?.command === "string" ? state.input.command : typeof state.input?.cmd === "string" ? state.input.cmd : "";
    const exit = state.metadata?.exit ?? state.metadata?.exitCode;
    const ended = state.status === "error" ? `failed${state.error ? `: ${oneLine(state.error, 100)}` : ""}` : exit === undefined ? "finished" : `exit ${String(exit)}`;
    lines.push(`  [command ${ended}] ${oneLine(command || part.tool, 140)}`.slice(0, MAX_OUTCOME_CHARS));
    if (lines.length >= MAX_OUTCOMES_PER_MESSAGE) break;
  }
  return lines;
}

function entryOf(message: MessageWithParts, budget: number): Entry | undefined {
  const info = message.info as MessageWithParts["info"] & { synthetic?: boolean; visibility?: string; summary?: unknown; error?: unknown; finish?: string };
  if (info.synthetic === true || info.visibility === "model-only" || info.summary) return undefined;
  if (info.role !== "user" && info.role !== "assistant") return undefined;
  const text = textOf(message.parts);
  const outcomes = info.role === "assistant" ? commandOutcomes(message.parts) : [];
  const failed = info.role === "assistant" && (Boolean(info.error) || info.finish === "error" || info.finish === "aborted");
  if (!text && outcomes.length === 0 && !failed) return undefined;
  // A `!` shell command is handed over whole or replaced whole, never cut in part.
  const shown = info.role === "user" ? (shellCommandMessageForModel(text, budget) ?? text) : text;
  const head = `${info.role === "user" ? "User" : "Assistant"}: ${shown}`.trimEnd();
  const note = failed ? "\n  [this turn did not finish; its partial work is shown above]" : "";
  return { id: String(info.id), line: [head, ...outcomes].join("\n") + note, pinned: false, outcomes: outcomes.length, failed };
}

export function selectAiHandoff(
  messages: readonly MessageWithParts[],
  options: { budgetChars?: unknown; targetContextTokens?: number | null; newMessageChars?: number; header?: string; taskId?: string; readTool?: boolean },
): AiHandoffSelection {
  let budget = clampAiHandoffChars(options.budgetChars);
  const excluded = ["reasoning", "tool output and file contents", "attachments", "the previous AI's own session state"];
  const none = (reason: AiHandoffRecord["reason"]): AiHandoffSelection => ({
    text: undefined,
    record: { version: 1, strategy: "none", includedMessageIds: [], omittedCount: 0, budgetChars: budget, excluded, reason, commandOutcomes: 0, failedTurns: 0 },
  });
  if (options.targetContextTokens && options.targetContextTokens > 0) {
    const room = Math.floor(options.targetContextTokens * CHARS_PER_TOKEN * AI_HANDOFF_WINDOW_SHARE) - Math.max(0, options.newMessageChars ?? 0);
    if (room < AI_HANDOFF_MIN_USEFUL_CHARS) return none("window-too-small");
    budget = Math.min(budget, room);
  }
  const entries: Entry[] = [];
  for (const message of messages) {
    const entry = entryOf(message, budget);
    if (entry) entries.push(entry);
  }
  if (entries.length === 0) return none("nothing-to-carry");
  const firstUser = messages.find((message) => message.info.role === "user" && entries.some((entry) => entry.id === String(message.info.id)));
  const pinnedId = firstUser ? String(firstUser.info.id) : undefined;
  const keep = new Set<string>();
  let size = 0;
  const cost = (entry: Entry) => entry.line.length + 2;
  // 1. The original request, if it fits whole.
  const pinned = entries.find((entry) => entry.id === pinnedId);
  if (pinned && cost(pinned) <= budget) {
    keep.add(pinned.id);
    size += cost(pinned);
  }
  // 2. The newest whole messages that still fit.
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (keep.has(entry.id)) continue;
    if (size + cost(entry) > budget) continue;
    keep.add(entry.id);
    size += cost(entry);
  }
  const chosen = entries.filter((entry) => keep.has(entry.id));
  if (chosen.length === 0) return none("window-too-small");
  const omitted = entries.length - chosen.length;
  const note = omitted > 0
    ? `(${omitted} ${omitted === 1 ? "message is" : "messages are"} left out whole to keep this short; the original request is kept. ${readHint(options.taskId, options.readTool === true)})\n\n`
    : "";
  return {
    omittedLines: entries.filter((entry) => !keep.has(entry.id)).map((entry) => entry.line),
    text: `${options.header ?? AI_HANDOFF_HEADER}\n\n${note}${chosen.map((entry) => entry.line).join("\n\n")}`,
    record: {
      version: 1,
      strategy: "selection",
      includedMessageIds: chosen.map((entry) => entry.id),
      omittedCount: omitted,
      budgetChars: budget,
      excluded,
      commandOutcomes: chosen.reduce((sum, entry) => sum + entry.outcomes, 0),
      failedTurns: chosen.filter((entry) => entry.failed).length,
      ...(options.readTool && omitted > 0 ? { readTool: true as const } : {}),
    },
  };
}
