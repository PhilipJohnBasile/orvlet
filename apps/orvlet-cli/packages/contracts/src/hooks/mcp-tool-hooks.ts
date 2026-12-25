import { z } from "zod";
import { contractInteger } from "../schema-integer.js";

// MCP tool hooks (specs/hooks.md, "MCP tool hooks"): a hook that calls a tool of a configured MCP
// server. Only the user's own configuration file declares them (`mcpToolHooks`); projects and
// plugins cannot.

/** Tool call ids of calls an MCP tool hook makes; MCP tool hooks never run for them. */
export const MCP_TOOL_HOOK_CALL_ID_PREFIX = "hook_mcp_";

export const MAX_MCP_TOOL_HOOK_TIMEOUT_MS = 600_000;

/** Largest replacement result a PostToolUse hook may return (`updatedMCPToolOutput`), as JSON. */
export const MAX_MCP_TOOL_OUTPUT_REPLACEMENT_BYTES = 1_000_000;

export const McpToolHookConfigSchema = z
  .object({
    matcher: z.string().min(1).optional(),
    server: z.string().min(1).max(128),
    tool: z.string().min(1).max(256),
    arguments: z.record(z.string(), z.unknown()).optional(),
    /** When set, the hook's input JSON is added to the arguments under this name. */
    inputArgument: z.string().min(1).max(64).optional(),
    timeoutMs: contractInteger().positive().max(MAX_MCP_TOOL_HOOK_TIMEOUT_MS).optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

export type McpToolHookConfig = z.infer<typeof McpToolHookConfigSchema>;

const MCP_TOOL_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PermissionRequest",
  "PostToolUse",
  "PostToolUseFailure",
  "Stop",
  "SubagentStop",
  "PreCompact",
  "SessionEnd",
  "Notification",
  "PreModelSwitch",
  "PostModelSwitch",
  "Interrupt",
  "PostCompact",
  "CwdChanged",
  "FileChanged",
  "InstructionsLoaded",
  "ConfigChange",
  "WorkspaceFolderAdded",
  "StopFailure",
  "TaskCreated",
  "ElicitationResult",
  "PermissionDenied",
  "AssistantDisplay",
] as const;

export type McpToolHookEventName = (typeof MCP_TOOL_HOOK_EVENTS)[number];

export type McpToolHooksConfig = Partial<Record<McpToolHookEventName, McpToolHookConfig[]>>;

export const McpToolHooksConfigSchema: z.ZodType<McpToolHooksConfig> = z
  .object(
    Object.fromEntries(
      MCP_TOOL_HOOK_EVENTS.map((event) => [event, z.array(McpToolHookConfigSchema).optional()]),
    ) as Record<McpToolHookEventName, z.ZodOptional<z.ZodArray<typeof McpToolHookConfigSchema>>>,
  )
  .strict() as unknown as z.ZodType<McpToolHooksConfig>;
