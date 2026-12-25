// Session replay model (specs/session-replay.md): the replay shape, its limits and small pure
// helpers shared by the builder, the diff reader and the file validation.
import type { OrvletPersistedMessage, OrvletPersistedToolCall } from "./orvlet-task-types-core.js";

export const SESSION_REPLAY_FORMAT = "orvlet-replay";
export const SESSION_REPLAY_VERSION = 1;

export const SESSION_REPLAY_LIMITS = {
  inputChars: 16_000,
  outputChars: 32_000,
  textChars: 64_000,
  diffFiles: 20,
  diffLinesPerFile: 400,
  subagents: 20,
  subagentSteps: 500,
  steps: 5_000,
  fileBytes: 20 * 1024 * 1024,
} as const;

export type SessionReplayToolStatus = "completed" | "failed" | "denied" | "stopped" | "running";
export type SessionReplaySubagentStatus = "success" | "failed" | "cancelled" | "lost" | "running";

export interface SessionReplayDiffFile {
  path: string;
  additions: number;
  deletions: number;
  /** Unified hunk lines (`@@ … @@`, ` context`, `-removed`, `+added`). */
  lines: string[];
  omittedLines?: number;
}

interface SessionReplayStepBase {
  index: number;
  /** Recorded time in ms (may repeat; 0 when unknown). */
  timestamp: number;
  /** 0 for the main task, 1 inside a subagent's timeline. */
  depth: 0 | 1;
}

export type SessionReplayStep = SessionReplayStepBase &
  (
    | { kind: "user"; text: string; attachments?: string[] }
    | { kind: "assistant"; text: string; textOmittedChars?: number }
    | {
        kind: "tool";
        toolName: string;
        subject?: string;
        status: SessionReplayToolStatus;
        input: string;
        inputOmittedChars?: number;
        output: string;
        outputOmittedChars?: number;
        /** The Host had already shortened this output before the replay read it. */
        outputShortenedByHost?: true;
        error?: string;
      }
    | { kind: "diff"; toolName: string; files: SessionReplayDiffFile[]; omittedFiles?: number }
    | { kind: "subagent-start"; subagentId: string; agentType: string; title: string }
    | {
        kind: "subagent-end";
        subagentId: string;
        agentType: string;
        title: string;
        status: SessionReplaySubagentStatus;
        summary?: string;
        /** The subagent's own history could not be read. */
        unreadable?: true;
      }
  );

export type SessionReplayStepKind = SessionReplayStep["kind"];

export interface SessionReplay {
  format: typeof SESSION_REPLAY_FORMAT;
  version: typeof SESSION_REPLAY_VERSION;
  title: string;
  taskId: string;
  /** Newest recorded message time (ms); 0 for an empty task. */
  recordedAt: number;
  generatedAt: number;
  /** Set by Export replay after redaction. */
  redacted?: boolean;
  /** What the limits left out. */
  omitted?: { steps?: number; subagents?: number; subagentSteps?: number };
  steps: SessionReplayStep[];
}

export interface SessionReplaySubagentInput {
  childSessionId: string;
  toolCallId?: string;
  agentType: string;
  title: string;
  status: SessionReplaySubagentStatus;
  summary?: string;
  startedAt?: number;
  /** null when the child's history could not be read. */
  messages: readonly OrvletPersistedMessage[] | null;
}

export interface BuildSessionReplayInput {
  taskId: string;
  title: string;
  messages: readonly OrvletPersistedMessage[];
  subagents?: readonly SessionReplaySubagentInput[];
  now: number;
}

export const EDIT_TOOLS = new Set([
  "edit",
  "multiedit",
  "write",
  "applypatch",
  "apply_patch",
  "notebookedit",
  "str_replace_editor",
  "ast_edit",
]);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readString(record: unknown, key: string): string | undefined {
  if (!isRecord(record)) return undefined;
  const value = record[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** Keeps the first and last halves of an over-long text; returns the omitted character count. */
export function shortenReplayText(text: string, max: number): { text: string; omitted: number } {
  if (text.length <= max) return { text, omitted: 0 };
  const half = Math.floor(max / 2);
  const omitted = text.length - half * 2;
  return {
    text: `${text.slice(0, half)}\n… ${omitted.toLocaleString("en-US")} characters not shown …\n${text.slice(text.length - half)}`,
    omitted,
  };
}

export function stringifyValue(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? "";
  } catch {
    return String(value);
  }
}

export function toolNameOf(tool: OrvletPersistedToolCall): string {
  return (tool.toolName ?? tool.kind ?? tool.title ?? "").trim() || "Tool";
}

export function displayOf(tool: OrvletPersistedToolCall): Record<string, unknown> | undefined {
  for (const source of [tool.raw, tool.output]) {
    if (!isRecord(source)) continue;
    const display = source.display ?? (isRecord(source.metadata) ? source.metadata.display : undefined);
    if (isRecord(display)) return display;
  }
  return undefined;
}
