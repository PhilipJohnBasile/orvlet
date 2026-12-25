// Optional MCP servers and per-tool output limits
// (specs/mcp-optional-servers-and-output-limits.md): the shared bounds, the protocol schema
// fragment and the lenient reader the desktop uses for its MCP settings file.
import { z } from "zod";

export const MCP_DEFAULT_STARTUP_GRACE_MS = 3_000;
export const MCP_MAX_STARTUP_GRACE_MS = 60_000;
export const MCP_MIN_OUTPUT_TOKENS = 100;
export const MCP_MAX_OUTPUT_TOKENS = 1_000_000;
export const MCP_MAX_TOOL_OUTPUT_LIMITS = 200;
/** "Expose anyway" decisions kept per server (specs/prompt-injection-warnings.md). */
export const MCP_MAX_EXPOSED_FLAGGED_TOOLS = 200;
const DEFINITION_HASH = /^[0-9a-f]{64}$/;
/** Always-loaded tool choices kept per server (specs/mcp-always-loaded-tools.md). */
export const MCP_MAX_ALWAYS_LOAD_TOOLS = 200;
/** Most schema tokens always-loaded tools may use, before the context-window share. */
export const MCP_ALWAYS_LOAD_TOKEN_BUDGET = 8_000;
/** Share of the step model's context window always-loaded tools may use. */
export const MCP_ALWAYS_LOAD_CONTEXT_SHARE = 0.05;

/** The schema-token budget of always-loaded tools for a context window. */
export function mcpAlwaysLoadTokenBudget(contextWindow: number | undefined): number {
  if (!contextWindow || contextWindow <= 0) return MCP_ALWAYS_LOAD_TOKEN_BUDGET;
  return Math.min(MCP_ALWAYS_LOAD_TOKEN_BUDGET, Math.floor(contextWindow * MCP_ALWAYS_LOAD_CONTEXT_SHARE));
}

/** Bounds of the per-server startup and tool-call timeouts, in ms (specs/mcp-tool-filters-and-timeouts.md). */
export const MCP_MIN_TIMEOUT_MS = 100;
export const MCP_MAX_TIMEOUT_MS = 3_600_000;
/** Names kept in one allow or deny list. */
export const MCP_MAX_TOOL_FILTER_NAMES = 500;

export interface McpStartupAndOutputFields {
  /** Allow list: only these tools of the server are exposed (specs/mcp-tool-filters-and-timeouts.md). */
  enabledTools?: string[];
  /** Deny list: these tools of the server are never exposed; wins over `enabledTools`. */
  disabledTools?: string[];
  /** Budget for connecting and listing tools, in ms; replaces `timeoutMs` for startup. */
  startupTimeoutMs?: number;
  /** Budget for one tool call, in ms; replaces `timeoutMs` for calls. */
  toolTimeoutMs?: number;
  optional?: boolean;
  startupGraceMs?: number;
  maxOutputTokens?: number;
  toolMaxOutputTokens?: Record<string, number>;
  /** Tool name to the definition hash the user chose to expose although it was flagged. */
  exposeFlaggedTools?: Record<string, string>;
  /** Tool name to the user's always-load choice; `false` overrides the server's flag. */
  alwaysLoadTools?: Record<string, boolean>;
  /**
   * Run tools the server declares read-only (`readOnlyHint: true`, not destructive) without asking;
   * every other tool of the server still asks (specs/approval-controls.md, "Read-only MCP tools").
   */
  autoApproveReadOnly?: boolean;
  /** Channels (specs/mcp-channels.md): events the server pushes into a running task. */
  channelEnabled?: boolean;
  /** Senders whose events are delivered; empty delivers nothing, `"*"` allows every sender. */
  channelAllowedSenders?: string[];
  /** Relay this server's task approval prompts to the server. */
  channelRelayApprovals?: boolean;
}

export const MCP_MAX_CHANNEL_SENDERS = 50;
export const MCP_MAX_CHANNEL_SENDER_CHARS = 200;

const outputTokensSchema = z.number().int().min(MCP_MIN_OUTPUT_TOKENS).max(MCP_MAX_OUTPUT_TOKENS);

/** Fields of an Orvlet Protocol MCP server entry (strict DTO). */
const toolFilterSchema = z.array(z.string().trim().min(1).max(200)).max(MCP_MAX_TOOL_FILTER_NAMES);
const serverTimeoutSchema = z.number().int().min(MCP_MIN_TIMEOUT_MS).max(MCP_MAX_TIMEOUT_MS);

export const mcpStartupAndOutputFieldsShape = {
  enabledTools: toolFilterSchema.optional(),
  disabledTools: toolFilterSchema.optional(),
  startupTimeoutMs: serverTimeoutSchema.optional(),
  toolTimeoutMs: serverTimeoutSchema.optional(),
  optional: z.boolean().optional(),
  startupGraceMs: z.number().int().min(0).max(MCP_MAX_STARTUP_GRACE_MS).optional(),
  maxOutputTokens: outputTokensSchema.optional(),
  toolMaxOutputTokens: z
    .record(z.string().min(1), outputTokensSchema)
    .refine((limits) => Object.keys(limits).length <= MCP_MAX_TOOL_OUTPUT_LIMITS)
    .optional(),
  exposeFlaggedTools: z
    .record(z.string().min(1), z.string().regex(DEFINITION_HASH))
    .refine((entries) => Object.keys(entries).length <= MCP_MAX_EXPOSED_FLAGGED_TOOLS)
    .optional(),
  alwaysLoadTools: z
    .record(z.string().min(1), z.boolean())
    .refine((entries) => Object.keys(entries).length <= MCP_MAX_ALWAYS_LOAD_TOOLS)
    .optional(),
  autoApproveReadOnly: z.boolean().optional(),
  channelEnabled: z.boolean().optional(),
  channelAllowedSenders: z
    .array(z.string().trim().min(1).max(MCP_MAX_CHANNEL_SENDER_CHARS))
    .max(MCP_MAX_CHANNEL_SENDERS)
    .optional(),
  channelRelayApprovals: z.boolean().optional(),
};

function isOutputTokens(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MCP_MIN_OUTPUT_TOKENS &&
    value <= MCP_MAX_OUTPUT_TOKENS
  );
}

/**
 * The valid fields of a stored server entry. An invalid field is dropped and the server kept, as
 * the desktop does for `timeoutMs`.
 */
export function readMcpStartupAndOutputFields(config: Record<string, unknown>): McpStartupAndOutputFields {
  const fields: McpStartupAndOutputFields = {};
  for (const key of ["enabledTools", "disabledTools"] as const) {
    const raw = config[key];
    if (Array.isArray(raw)) {
      const names = raw
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0 && entry.length <= 200)
        .slice(0, MCP_MAX_TOOL_FILTER_NAMES);
      if (names.length > 0 || raw.length === 0) fields[key] = names;
    }
  }
  for (const key of ["startupTimeoutMs", "toolTimeoutMs"] as const) {
    const raw = config[key];
    if (typeof raw === "number" && Number.isInteger(raw) && raw >= MCP_MIN_TIMEOUT_MS && raw <= MCP_MAX_TIMEOUT_MS) {
      fields[key] = raw;
    }
  }
  if (typeof config.optional === "boolean") fields.optional = config.optional;
  if (config.autoApproveReadOnly === true) fields.autoApproveReadOnly = true;
  if (config.channelEnabled === true) fields.channelEnabled = true;
  if (config.channelRelayApprovals === true) fields.channelRelayApprovals = true;
  if (Array.isArray(config.channelAllowedSenders)) {
    const senders = config.channelAllowedSenders
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0 && entry.length <= MCP_MAX_CHANNEL_SENDER_CHARS)
      .slice(0, MCP_MAX_CHANNEL_SENDERS);
    if (senders.length > 0) fields.channelAllowedSenders = senders;
  }
  const grace = config.startupGraceMs;
  if (typeof grace === "number" && Number.isInteger(grace) && grace >= 0 && grace <= MCP_MAX_STARTUP_GRACE_MS) {
    fields.startupGraceMs = grace;
  }
  if (isOutputTokens(config.maxOutputTokens)) fields.maxOutputTokens = config.maxOutputTokens;
  const perTool = config.toolMaxOutputTokens;
  if (typeof perTool === "object" && perTool !== null && !Array.isArray(perTool)) {
    const entries = Object.entries(perTool).filter(
      (entry): entry is [string, number] => entry[0].length > 0 && isOutputTokens(entry[1]),
    );
    if (entries.length > 0 && entries.length <= MCP_MAX_TOOL_OUTPUT_LIMITS) {
      fields.toolMaxOutputTokens = Object.fromEntries(entries);
    }
  }
  const exposed = config.exposeFlaggedTools;
  if (typeof exposed === "object" && exposed !== null && !Array.isArray(exposed)) {
    const entries = Object.entries(exposed).filter(
      (entry): entry is [string, string] => entry[0].length > 0 && typeof entry[1] === "string" && DEFINITION_HASH.test(entry[1]),
    );
    if (entries.length > 0 && entries.length <= MCP_MAX_EXPOSED_FLAGGED_TOOLS) {
      fields.exposeFlaggedTools = Object.fromEntries(entries);
    }
  }
  const alwaysLoad = config.alwaysLoadTools;
  if (typeof alwaysLoad === "object" && alwaysLoad !== null && !Array.isArray(alwaysLoad)) {
    const entries = Object.entries(alwaysLoad).filter(
      (entry): entry is [string, boolean] => entry[0].length > 0 && typeof entry[1] === "boolean",
    );
    if (entries.length > 0 && entries.length <= MCP_MAX_ALWAYS_LOAD_TOOLS) {
      fields.alwaysLoadTools = Object.fromEntries(entries);
    }
  }
  return fields;
}
