// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Typed results of a run for the embedding program (specs/sdk-host-control.md): the terminal
// reason, usage and timings of a prompt, per-run caps, structured output, and the display metadata
// and outcome of tool calls in the update stream.
import type { TerminalReason } from "./acp-error.js";
import type { DeferredToolCall } from "./host-hooks.js";

export { TERMINAL_REASONS, type TerminalReason } from "./acp-error.js";

/** Per-run caps (row 1894); a cap stops the run cleanly and keeps its partial results. */
export interface PromptCaps {
  /** Most model requests of the run. */
  maxTurns?: number;
  /** Most priced cost of the run in US dollars; applies only where the model has a price. */
  maxCostUsd?: number;
  /** Input plus output tokens the run may use; the model is told to pace itself against it. */
  tokenBudget?: number;
}

export interface PromptRunOptions {
  caps?: PromptCaps;
  /** A JSON Schema the final answer must match; the model repairs a mismatch up to `outputRetries` times. */
  outputSchema?: Record<string, unknown>;
  /** Repairs allowed for `outputSchema` (0-5, default 2). */
  outputRetries?: number;
  /** The host's own id for this message; echoed in the result. */
  messageId?: string;
  /** Tell the model the decisions a person made for the tool calls a hook deferred (row 1828). */
  resumeDeferred?: boolean;
  /** Deliver the text exactly as written: no slash commands, no `!`/`@` expansion, no attachments (row 1863). */
  verbatim?: boolean;
  /** The caller's trace context; default: the active OpenTelemetry span. `false` sends none (row 1886). */
  traceContext?: import("./client-protocol.js").OrvletTraceContext | false;
}

export interface RunUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  modelRequests: number;
  toolCalls: number;
  /** Absent when no request of the run had a price. */
  costUsd?: number;
}

export interface RunTimings {
  startedAt: string;
  endedAt: string;
  durationMs: number;
}

/** What `_meta.orvlet` of a finished prompt tells the host. */
export interface RunSummary {
  terminalReason: TerminalReason;
  turnId?: string;
  usage: RunUsage;
  timings: RunTimings;
  /** The run was stopped by a cap or an interrupt; everything it did is kept. */
  partial?: boolean;
  costCap?: "unpriced";
  structuredOutput?: unknown;
  messageId?: string;
  /** Tool calls a hook deferred in this run: the run waits for a person (row 1828). */
  deferredToolCalls?: DeferredToolCall[];
}

export type ToolIcon =
  | "file"
  | "edit"
  | "terminal"
  | "search"
  | "globe"
  | "plug"
  | "agent"
  | "checklist"
  | "mode"
  | "tool";
const ICONS: readonly string[] = ["file", "edit", "terminal", "search", "globe", "plug", "agent", "checklist", "mode", "tool"];

export type ToolOutcome = "denied" | "user_feedback" | "interrupted" | "cancelled";
const OUTCOMES: readonly string[] = ["denied", "user_feedback", "interrupted", "cancelled"];

export interface ToolFileReference {
  path: string;
  role: "changed" | "output";
}

/** Display metadata of a tool call (row 1916); `outcome` and `files` appear on the update that ends the call. */
export interface ToolDisplay {
  displayName: string;
  icon: ToolIcon;
  outcome?: ToolOutcome;
  files?: ToolFileReference[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The display metadata of a `tool_call` or `tool_call_update`, validated; `undefined` when the
 * update has none (not a tool update, or an agent that does not send it). Hosts render tool
 * activity from this instead of parsing wire names or result text.
 */
export function toolDisplayOf(update: { _meta?: unknown }): ToolDisplay | undefined {
  const meta = isRecord(update._meta) ? update._meta : undefined;
  const orvlet = isRecord(meta?.orvlet) ? meta.orvlet : undefined;
  const tool = isRecord(orvlet?.tool) ? orvlet.tool : undefined;
  if (!tool || typeof tool.displayName !== "string" || typeof tool.icon !== "string" || !ICONS.includes(tool.icon)) return undefined;
  const files = Array.isArray(tool.files)
    ? tool.files.flatMap((file): ToolFileReference[] =>
        isRecord(file) && typeof file.path === "string" && (file.role === "changed" || file.role === "output")
          ? [{ path: file.path, role: file.role }]
          : [],
      )
    : [];
  return {
    displayName: tool.displayName,
    icon: tool.icon as ToolIcon,
    ...(typeof tool.outcome === "string" && OUTCOMES.includes(tool.outcome) ? { outcome: tool.outcome as ToolOutcome } : {}),
    ...(files.length > 0 ? { files } : {}),
  };
}

/** The `_meta.orvlet` request fields for a prompt: caps, output schema and message id. */
export function promptMeta(options: PromptRunOptions | undefined): Record<string, unknown> {
  const orvlet: Record<string, unknown> = {};
  if (options?.caps?.maxTurns !== undefined) orvlet.maxTurns = options.caps.maxTurns;
  if (options?.caps?.maxCostUsd !== undefined) orvlet.maxCostUsd = options.caps.maxCostUsd;
  if (options?.caps?.tokenBudget !== undefined) orvlet.tokenBudget = options.caps.tokenBudget;
  if (options?.outputSchema !== undefined) orvlet.outputSchema = options.outputSchema;
  if (options?.outputRetries !== undefined) orvlet.outputRetries = options.outputRetries;
  if (options?.messageId !== undefined) orvlet.messageId = options.messageId;
  if (options?.resumeDeferred) orvlet.resumeDeferred = true;
  if (options?.verbatim) orvlet.verbatim = true;
  return orvlet;
}

/** Reads `_meta.orvlet` of a prompt result into a typed summary; `undefined` for a plain ACP result. */
export function readRunSummary(result: unknown): (RunSummary & { text?: string }) | undefined {
  const meta = isRecord(result) && isRecord(result._meta) && isRecord(result._meta.orvlet) ? result._meta.orvlet : undefined;
  if (!meta || typeof meta.terminalReason !== "string" || !isRecord(meta.usage) || !isRecord(meta.timings)) return undefined;
  return {
    terminalReason: meta.terminalReason as TerminalReason,
    ...(typeof meta.turnId === "string" ? { turnId: meta.turnId } : {}),
    usage: meta.usage as unknown as RunUsage,
    timings: meta.timings as unknown as RunTimings,
    ...(meta.partial === true ? { partial: true as const } : {}),
    ...(meta.costCap === "unpriced" ? { costCap: "unpriced" as const } : {}),
    ...(meta.structuredOutput !== undefined ? { structuredOutput: meta.structuredOutput } : {}),
    ...(typeof meta.messageId === "string" ? { messageId: meta.messageId } : {}),
    ...(Array.isArray(meta.deferredToolCalls) ? { deferredToolCalls: meta.deferredToolCalls as DeferredToolCall[] } : {}),
    ...(typeof meta.text === "string" ? { text: meta.text } : {}),
  };
}
