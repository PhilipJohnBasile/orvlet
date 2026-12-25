// Terminal output and tool results of a trajectory point (specs/trajectory-time-travel-row3408.md,
// "Scrubber and per-step diffs"): read from the conversation's own tool-call rows (the event log as the
// conversation projects it), masked by the tool card's display projection, then bounded. Pure except
// for the paged row reader, which only reads.
import type { ConversationRow, ToolCallRow, V4ConversationRowsRangeParams, V4ConversationRowsRangeResult } from "@orvlet/shared/orvlet-protocol-v4";
import { projectToolCallNodeForDisplay } from "@/ToolCallBlocks/secretMasking.js";
import { toolCallRowToLegacyNode } from "@/v4/toolCallRowAdapter.js";
import type { TrajectoryPoint } from "@/v4/trajectoryRetry.js";

export const STEP_OUTPUT_PAGE_SIZE = 200;
export const STEP_OUTPUT_MAX_PAGES = 25;
export const STEP_OUTPUT_MAX_CALLS = 20;
export const STEP_OUTPUT_MAX_CHARS = 4_000;
/** Like the conversation find index: a field longer than this is not masked piecemeal, so it is not shown. */
export const STEP_OUTPUT_MASK_WINDOW_CHARS = 32_768;
const SUMMARY_MAX_CHARS = 300;

export interface StepToolOutput {
  toolCallId: string;
  toolName: string;
  status: ToolCallRow["status"];
  /** The command (shell tools) or a short argument summary, masked. */
  summary: string;
  /** Result or error text, masked and cut to STEP_OUTPUT_MAX_CHARS; empty when there is none. */
  text: string;
  /** Characters cut from `text` by the bound. */
  omittedChars: number;
  /** The text was too long to mask safely here and is not shown. */
  tooLong: boolean;
  /** The event log itself kept only part of the result. */
  truncatedInLog: boolean;
  isError: boolean;
}

export interface StepToolOutputs {
  calls: StepToolOutput[];
  /** Tool calls of the point not shown because of STEP_OUTPUT_MAX_CALLS. */
  moreCalls: number;
}

type RowsRange = (params: V4ConversationRowsRangeParams) => Promise<V4ConversationRowsRangeResult>;

/** Reads the conversation's tool-call rows from the newest row back, at most STEP_OUTPUT_MAX_PAGES pages. */
export async function readTrajectoryToolRows(rowsRange: RowsRange, sessionId: string): Promise<ToolCallRow[]> {
  const rows: ToolCallRow[] = [];
  let beforeRowId: number | undefined;
  for (let page = 0; page < STEP_OUTPUT_MAX_PAGES; page += 1) {
    const result = await rowsRange({ sessionId, limit: STEP_OUTPUT_PAGE_SIZE, ...(beforeRowId !== undefined ? { beforeRowId } : {}) });
    rows.unshift(...result.rows.filter((row: ConversationRow): row is ToolCallRow => row.kind === "toolCall"));
    const oldest = result.rows[0]?.rowId;
    if (!result.hasMore || oldest === undefined) break;
    beforeRowId = oldest;
  }
  return rows.sort((left, right) => left.rowId - right.rowId);
}

function cut(text: string, max: number): { text: string; omitted: number } {
  return text.length > max ? { text: text.slice(0, max), omitted: text.length - max } : { text, omitted: 0 };
}

function summaryOf(input: unknown, inputText: string): string {
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const record = input as Record<string, unknown>;
    for (const key of ["command", "cmd", "file_path", "path", "pattern", "url", "query"]) {
      if (typeof record[key] === "string" && record[key]) return cut(record[key] as string, SUMMARY_MAX_CHARS).text;
    }
    try {
      return cut(JSON.stringify(record), SUMMARY_MAX_CHARS).text;
    } catch {
      return "";
    }
  }
  return typeof input === "string" ? cut(input, SUMMARY_MAX_CHARS).text : cut(inputText, SUMMARY_MAX_CHARS).text;
}

/** One tool row as the scrubber shows it: projected (masked) exactly like its tool card, then bounded. */
export function stepToolOutput(row: ToolCallRow): StepToolOutput {
  const raw = row.status === "error" && row.error ? row.error.message : row.output?.text ?? "";
  const tooLong =
    raw.length > STEP_OUTPUT_MASK_WINDOW_CHARS ||
    row.inputText.length > STEP_OUTPUT_MASK_WINDOW_CHARS ||
    (row.output?.text.length ?? 0) > STEP_OUTPUT_MASK_WINDOW_CHARS;
  const base = {
    toolCallId: row.toolCallId,
    toolName: row.toolName,
    status: row.status,
    truncatedInLog: Boolean(row.output?.truncated),
    isError: row.status === "error",
  };
  if (tooLong) return { ...base, summary: "", text: "", omittedChars: raw.length, tooLong: true };
  const projected = projectToolCallNodeForDisplay(toolCallRowToLegacyNode(row)).node.toolCall;
  const output = typeof projected.output === "string" ? projected.output : "";
  const error = typeof projected.error === "string" ? projected.error : "";
  const shown = row.status === "error" ? error || output : output;
  const bounded = cut(shown.replace(/\s+$/u, ""), STEP_OUTPUT_MAX_CHARS);
  return { ...base, summary: summaryOf(projected.input, ""), text: bounded.text, omittedChars: bounded.omitted, tooLong: false };
}

/** The tool calls of a turn or step: rows whose assistant message is one of the point's messages. */
export function stepToolOutputs(rows: readonly ToolCallRow[], point: TrajectoryPoint): StepToolOutputs {
  const ids = new Set(point.messageIds ?? []);
  if (ids.size === 0) return { calls: [], moreCalls: 0 };
  const matching = rows.filter((row) => row.assistantResponseId !== undefined && ids.has(row.assistantResponseId));
  return {
    calls: matching.slice(0, STEP_OUTPUT_MAX_CALLS).map(stepToolOutput),
    moreCalls: Math.max(0, matching.length - STEP_OUTPUT_MAX_CALLS),
  };
}
