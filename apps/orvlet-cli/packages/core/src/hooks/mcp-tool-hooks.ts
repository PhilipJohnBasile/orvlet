// MCP tool hooks (specs/hooks.md, "MCP tool hooks"): a user-configured hook that calls a tool of a
// configured MCP server. The call is an ordinary tool call through the session's executor, so the
// offered-tool gate, permission rules, the mode, approvals and command hooks all apply; a hook
// never gets an approval the model would not get.
import {
  CoreErrorType,
  HookEventName,
  HookJSONOutputSchema,
  MCP_TOOL_HOOK_CALL_ID_PREFIX,
  createCoreError,
  type HookExecutionDescriptor,
  type HookInput,
  type HookJSONOutput,
  type McpToolHookConfig,
  type McpToolHookEventName,
  type McpToolHooksConfig,
} from "@orvlet/contracts";
import type { HookRegistration } from "./types.js";

export type McpToolHookCallResult = { ok: true; output: unknown } | { ok: false; message: string };

export interface McpToolHookCallPort {
  callTool(request: {
    toolCallId: string;
    serverName: string;
    toolName: string;
    arguments: Record<string, unknown>;
    signal?: AbortSignal;
    offeredToolNames?: ReadonlySet<string>;
  }): Promise<McpToolHookCallResult>;
}

/** Whether a hook input belongs to a tool call an MCP tool hook made (no recursion). */
export function isMcpToolHookCall(input: HookInput): boolean {
  return "toolCallId" in input && String(input.toolCallId).startsWith(MCP_TOOL_HOOK_CALL_ID_PREFIX);
}

export function createMcpToolHookRegistrations(
  config: McpToolHooksConfig | undefined,
  port: McpToolHookCallPort,
  defaultTimeoutMs: number,
): HookRegistration[] {
  if (!config) return [];
  const registrations: HookRegistration[] = [];
  for (const [eventName, hooks] of Object.entries(config) as Array<[McpToolHookEventName, McpToolHookConfig[] | undefined]>) {
    if (!Object.values(HookEventName).includes(eventName)) continue;
    for (const [index, hook] of (hooks ?? []).entries()) {
      if (hook.enabled === false) continue;
      const timeoutMs = hook.timeoutMs ?? defaultTimeoutMs;
      const descriptor: HookExecutionDescriptor = {
        clientVisible: true,
        sourceKind: "user",
        executionType: "process",
        executionMode: "foreground",
        commandDisplay: `MCP tool ${hook.server}/${hook.tool}`,
        timeoutMs,
      };
      registrations.push({
        // MCP tool hooks never run for a call an MCP tool hook made; command hooks still do.
        admission: (input) =>
          isMcpToolHookCall(input) ? { allowed: false, skipLifecycle: true } : { allowed: true },
        callback: (input, context) =>
          runMcpToolHook(hook, input, port, context.signal, context.offeredToolNames),
        descriptor,
        event: eventName,
        matcher: hook.matcher,
        source: `mcp.${eventName}.${index}`,
        sourceKind: "user",
        timeoutMs,
      });
    }
  }
  return registrations;
}

async function runMcpToolHook(
  hook: McpToolHookConfig,
  input: HookInput,
  port: McpToolHookCallPort,
  signal: AbortSignal | undefined,
  offeredToolNames: ReadonlySet<string> | undefined,
): Promise<HookJSONOutput | undefined> {
  const args: Record<string, unknown> = {
    ...hook.arguments,
    ...(hook.inputArgument ? { [hook.inputArgument]: toHookPayload(input) } : {}),
  };
  const result = await port.callTool({
    toolCallId: `${MCP_TOOL_HOOK_CALL_ID_PREFIX}${crypto.randomUUID()}`,
    serverName: hook.server,
    toolName: hook.tool,
    arguments: args,
    ...(signal ? { signal } : {}),
    ...(offeredToolNames === undefined ? {} : { offeredToolNames }),
  });
  if (!result.ok) {
    throw createCoreError(CoreErrorType.ToolExecutionFailed, `MCP tool hook failed: ${result.message}`, {
      context: { hookEventName: input.hookEventName, server: hook.server, tool: hook.tool },
      recoverable: true,
    });
  }
  return readHookOutput(result.output, input.hookEventName);
}

/** The same fields a command hook reads on stdin, without the transcript file. */
function toHookPayload(input: HookInput): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    ...JSON.parse(JSON.stringify(input)),
    hook_event_name: input.hookEventName,
    permission_mode: input.mode,
    session_id: input.sessionId,
  };
  if ("toolName" in input) {
    payload.tool_name = input.toolName;
    payload.tool_input = input.toolInput;
    payload.tool_use_id = input.toolCallId;
  }
  if (input.hookEventName === HookEventName.PostToolUse) payload.tool_response = input.toolResponse;
  return payload;
}

/** The tool result is read like a command hook's stdout; an error result is a hook failure. */
function readHookOutput(output: unknown, event: string): HookJSONOutput | undefined {
  if (!isRecord(output)) return undefined;
  const content = Array.isArray(output.content) ? output.content.filter(isRecord) : [];
  if (output.isError === true) {
    const text = content.map((block) => (typeof block.text === "string" ? block.text : "")).join("\n");
    throw createCoreError(CoreErrorType.ToolExecutionFailed, `MCP tool hook returned an error: ${text.slice(0, 2_000)}`, {
      context: { hookEventName: event },
      recoverable: true,
    });
  }
  const candidate = isRecord(output.structuredContent)
    ? output.structuredContent
    : parseJsonObject(content.find((block) => block.type === "text" && typeof block.text === "string")?.text);
  if (!candidate) return undefined;
  const validation = HookJSONOutputSchema.safeParse(candidate);
  if (!validation.success) {
    throw createCoreError(CoreErrorType.ToolExecutionFailed, "MCP tool hook output failed HookJSONOutput schema validation", {
      context: { errors: validation.error.issues.slice(0, 20), hookEventName: event },
      recoverable: true,
    });
  }
  return validation.data as HookJSONOutput;
}

function parseJsonObject(text: unknown): Record<string, unknown> | undefined {
  if (typeof text !== "string") return undefined;
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
