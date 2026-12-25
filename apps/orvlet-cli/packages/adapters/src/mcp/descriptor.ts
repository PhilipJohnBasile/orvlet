import type {
  JsonSchema,
  McpServerConfig,
  McpToolAnnotations,
  McpToolDescriptor,
} from "@orvlet/contracts";
import { parseMcpToolUiMeta } from "./mcp-apps/tool-ui-meta.js";

export function normalizeMcpToolDescriptor(
  serverName: string,
  tool: unknown,
  timeoutMs?: number,
): McpToolDescriptor {
  const record = isRecord(tool) ? tool : {};
  const toolName = typeof record.name === "string" ? record.name : "unknown";
  const ui = parseMcpToolUiMeta(record);
  return {
    serverName,
    toolName,
    name: `mcp__${sanitizeMcpName(serverName)}__${sanitizeMcpName(toolName)}`,
    ...(titleOf(record) ? { title: titleOf(record) } : {}),
    description: typeof record.description === "string" ? record.description : undefined,
    timeoutMs,
    inputSchema: normalizeInputSchema(record.inputSchema),
    outputSchema: isRecord(record.outputSchema) ? (record.outputSchema as JsonSchema) : undefined,
    annotations: normalizeAnnotations(record.annotations),
    ...(ui ? { ui } : {}),
    ...(serverFlagsAlwaysLoad(record) ? { serverAlwaysLoad: true } : {}),
  };
}

/** Only the boolean `_meta.alwaysLoad: true` counts (specs/mcp-always-loaded-tools.md). */
function serverFlagsAlwaysLoad(record: Record<string, unknown>): boolean {
  const meta = record._meta;
  return isRecord(meta) && meta.alwaysLoad === true;
}

/**
 * Whether the tool is always loaded: the user's choice in the server's configuration, else the
 * server's flag (specs/mcp-always-loaded-tools.md). Set by the adapter, never by the server.
 */
export function withMcpAlwaysLoad(
  descriptor: McpToolDescriptor,
  config: Pick<McpServerConfig, "alwaysLoadTools">,
): McpToolDescriptor {
  const { alwaysLoad: _ignored, ...rest } = descriptor;
  const choice =
    config.alwaysLoadTools && Object.hasOwn(config.alwaysLoadTools, descriptor.toolName)
      ? config.alwaysLoadTools[descriptor.toolName]
      : undefined;
  const alwaysLoad = choice ?? descriptor.serverAlwaysLoad === true;
  return alwaysLoad ? { ...rest, alwaysLoad: true } : rest;
}

/**
 * Read-only tools without asking (specs/approval-controls.md, "Read-only MCP tools"): set only from
 * the user's server configuration, and only for a tool the server declares read-only and not
 * destructive. A server's own flag never sets it.
 */
export function withMcpReadOnlyAutoApprove(
  descriptor: McpToolDescriptor,
  config: Pick<McpServerConfig, "autoApproveReadOnly">,
): McpToolDescriptor {
  const { autoApproveReadOnly: _ignored, ...rest } = descriptor;
  const declaredReadOnly =
    descriptor.annotations?.readOnlyHint === true && descriptor.annotations?.destructiveHint !== true;
  return config.autoApproveReadOnly === true && declaredReadOnly ? { ...rest, autoApproveReadOnly: true } : rest;
}

/**
 * The tool's output limit from its server's configuration: the per-tool limit, else the server's
 * (specs/mcp-optional-servers-and-output-limits.md). Set by the adapter, never by the server.
 */
export function withMcpOutputLimit(
  descriptor: McpToolDescriptor,
  config: Pick<McpServerConfig, "maxOutputTokens" | "toolMaxOutputTokens">,
): McpToolDescriptor {
  const perTool = config.toolMaxOutputTokens
    ? Object.hasOwn(config.toolMaxOutputTokens, descriptor.toolName)
      ? config.toolMaxOutputTokens[descriptor.toolName]
      : undefined
    : undefined;
  const limit = perTool ?? config.maxOutputTokens;
  return limit === undefined ? descriptor : { ...descriptor, maxOutputTokens: limit };
}

/**
 * The user's "Expose anyway" hash for this tool from its server's configuration
 * (specs/prompt-injection-warnings.md, "MCP tool definitions"). Set by the adapter, never by the server.
 */
export function withMcpDefinitionOverride(
  descriptor: McpToolDescriptor,
  config: Pick<McpServerConfig, "exposeFlaggedTools">,
): McpToolDescriptor {
  const { flaggedDefinitionOverride: _ignored, ...rest } = descriptor;
  const hash =
    config.exposeFlaggedTools && Object.hasOwn(config.exposeFlaggedTools, descriptor.toolName)
      ? config.exposeFlaggedTools[descriptor.toolName]
      : undefined;
  return hash === undefined ? rest : { ...rest, flaggedDefinitionOverride: hash };
}

/**
 * Whether the server's allow and deny lists expose a tool (specs/mcp-tool-filters-and-timeouts.md):
 * the deny list wins; a non-empty or present allow list exposes only its names. Names are the
 * server's own tool names.
 */
export function isMcpToolExposed(
  toolName: string,
  config: Pick<McpServerConfig, "enabledTools" | "disabledTools">,
): boolean {
  if (config.disabledTools?.includes(toolName)) return false;
  if (config.enabledTools !== undefined) return config.enabledTools.includes(toolName);
  return true;
}

function titleOf(record: Record<string, unknown>): string | undefined {
  if (typeof record.title === "string" && record.title.length > 0) return record.title;
  const annotations = record.annotations;
  return isRecord(annotations) && typeof annotations.title === "string" && annotations.title.length > 0
    ? annotations.title
    : undefined;
}

function normalizeInputSchema(schema: unknown): JsonSchema {
  if (!isRecord(schema)) {
    return {
      type: "object",
      properties: {},
      additionalProperties: true,
    };
  }

  return {
    ...schema,
    type: "object",
    properties: isRecord(schema.properties) ? schema.properties : {},
  };
}

function normalizeAnnotations(value: unknown): McpToolAnnotations | undefined {
  if (!isRecord(value)) return undefined;
  return {
    readOnlyHint: typeof value.readOnlyHint === "boolean" ? value.readOnlyHint : undefined,
    destructiveHint: typeof value.destructiveHint === "boolean" ? value.destructiveHint : undefined,
    idempotentHint: typeof value.idempotentHint === "boolean" ? value.idempotentHint : undefined,
    openWorldHint: typeof value.openWorldHint === "boolean" ? value.openWorldHint : undefined,
  };
}

function sanitizeMcpName(name: string): string {
  const sanitized = name.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/_+/g, "_");
  return sanitized.length > 0 ? sanitized : "unknown";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
