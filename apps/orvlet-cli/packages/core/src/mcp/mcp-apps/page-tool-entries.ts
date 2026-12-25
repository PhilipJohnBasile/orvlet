/**
 * Page-registered MCP App tools in a live session (specs/mcp-apps.md, row 1621, "Agent-side
 * owner"). The owning Host publishes one mount's descriptors; this module re-validates the
 * whole set and projects each tool into an ordinary executor entry in the session's own
 * registry — no parallel tool system. The handler runs only after the executor's permission
 * flow allows the call, then routes it through the invoke port back to the owning window's
 * bridge, which asks the user again before the page runs. Entries live and die with the
 * mount: replacing a mount's set (an empty set is unmount) is the only mutation.
 */
import type { JsonSchema } from "@orvlet/contracts";
import type { ToolRegistry } from "../../tool/registry.js";
import type { ToolEntry } from "../../tool/types.js";
import { toModelVisibleMcpNamePart } from "../name.js";
import { McpToolOutputJsonSchema } from "../index.js";

export const MCP_APP_PAGE_TOOLS_MAX_TOOLS = 16;
export const MCP_APP_PAGE_TOOL_LIMITS = {
  maxDescriptionCharacters: 1_024,
  maxSchemaJsonCharacters: 8_192,
  maxArgumentsJsonCharacters: 65_536,
  maxResultBlocks: 16,
  maxResultCharacters: 32_000,
} as const;
/** The handler waits for a bridge approval plus the page; like an app tool call, 15 minutes. */
export const MCP_APP_PAGE_TOOL_CALL_TIMEOUT_MS = 15 * 60_000;

export interface McpAppPageToolDescriptorInput {
  /** The exposed name: `mcpapp__<server>__<name>`. */
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

export interface McpAppPageToolCallOutput {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

/** Routes one approved model call back to the owning window's bridge (the invoke method). */
export interface McpAppPageToolInvokePort {
  invoke(input: {
    mountId: string;
    serverName: string;
    exposedName: string;
    arguments: Record<string, unknown>;
    signal?: AbortSignal;
  }): Promise<McpAppPageToolCallOutput>;
}

export interface SetMcpAppPageToolsInput {
  mountId: string;
  serverName: string;
  tools: readonly McpAppPageToolDescriptorInput[];
  invoke: McpAppPageToolInvokePort;
}

const EXPOSED_NAME = /^mcpapp__[A-Za-z0-9_-]{1,128}__[A-Za-z0-9_-]{1,128}$/;

interface MountedPageTools {
  serverName: string;
  names: readonly string[];
}

/** Which page-tool names each mount owns, per registry; the registry itself stays the tool list. */
const mountsByRegistry = new WeakMap<ToolRegistry, Map<string, MountedPageTools>>();

function mountsOf(registry: ToolRegistry): Map<string, MountedPageTools> {
  let mounts = mountsByRegistry.get(registry);
  if (!mounts) {
    mounts = new Map();
    mountsByRegistry.set(registry, mounts);
  }
  return mounts;
}

function pageToolError(message: string): McpAppPageToolCallOutput {
  return { content: [{ type: "text", text: message }], isError: true };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Re-validates one mount's published set, all-or-nothing. The exposed prefix must name the
 * publishing server, so a mount can never claim another server's (or a built-in's) namespace.
 */
export function validateMcpAppPageToolDescriptors(
  serverName: string,
  tools: readonly McpAppPageToolDescriptorInput[],
): McpAppPageToolDescriptorInput[] {
  if (tools.length > MCP_APP_PAGE_TOOLS_MAX_TOOLS) {
    throw new Error(`A mount may publish at most ${MCP_APP_PAGE_TOOLS_MAX_TOOLS} page tools`);
  }
  const prefix = `mcpapp__${toModelVisibleMcpNamePart(serverName)}__`;
  const seen = new Set<string>();
  const validated: McpAppPageToolDescriptorInput[] = [];
  for (const tool of tools) {
    if (!EXPOSED_NAME.test(tool.name) || !tool.name.startsWith(prefix)) {
      throw new Error(`Page tool "${tool.name}" is not exposed under ${prefix}`);
    }
    if (seen.has(tool.name)) throw new Error(`Page tool "${tool.name}" is published twice`);
    seen.add(tool.name);
    if (
      tool.description !== undefined &&
      (typeof tool.description !== "string" ||
        tool.description.length > MCP_APP_PAGE_TOOL_LIMITS.maxDescriptionCharacters)
    ) {
      throw new Error(
        `Page tool "${tool.name}" has a description over ${MCP_APP_PAGE_TOOL_LIMITS.maxDescriptionCharacters} characters`,
      );
    }
    if (!isRecord(tool.inputSchema) || tool.inputSchema.type !== "object") {
      throw new Error(`Page tool "${tool.name}" needs an object inputSchema`);
    }
    let schemaJson: string;
    try {
      schemaJson = JSON.stringify(tool.inputSchema);
    } catch {
      throw new Error(`Page tool "${tool.name}" has an inputSchema that is not JSON`);
    }
    if (schemaJson.length > MCP_APP_PAGE_TOOL_LIMITS.maxSchemaJsonCharacters) {
      throw new Error(
        `Page tool "${tool.name}" has an inputSchema over ${MCP_APP_PAGE_TOOL_LIMITS.maxSchemaJsonCharacters} characters`,
      );
    }
    validated.push({
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      inputSchema: tool.inputSchema,
    });
  }
  return validated;
}

/** Bounds what the invoke port answered, exactly like the bridge bounds the page's result. */
export function boundMcpAppPageToolResult(value: unknown): McpAppPageToolCallOutput {
  if (!isRecord(value) || !Array.isArray(value.content)) {
    return pageToolError("The app returned a result Orvlet cannot use");
  }
  if (
    value.content.length === 0 ||
    value.content.length > MCP_APP_PAGE_TOOL_LIMITS.maxResultBlocks
  ) {
    return pageToolError(
      `The app returned a result with more than ${MCP_APP_PAGE_TOOL_LIMITS.maxResultBlocks} blocks`,
    );
  }
  const content: Array<{ type: "text"; text: string }> = [];
  let characters = 0;
  for (const block of value.content) {
    if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") {
      return pageToolError("The app returned a result that is not text");
    }
    characters += block.text.length;
    if (characters > MCP_APP_PAGE_TOOL_LIMITS.maxResultCharacters) {
      return pageToolError(
        `The app returned more than ${MCP_APP_PAGE_TOOL_LIMITS.maxResultCharacters} characters`,
      );
    }
    content.push({ type: "text", text: block.text });
  }
  return { content, ...(value.isError === true ? { isError: true } : {}) };
}

function createPageToolEntry(
  input: SetMcpAppPageToolsInput,
  descriptor: McpAppPageToolDescriptorInput,
): ToolEntry {
  const name = descriptor.name;
  return {
    capability: `Tool registered by ${input.serverName}'s MCP App: ${name}`,
    inputSchema: normalizeInputSchema(descriptor.inputSchema),
    outputSchema: McpToolOutputJsonSchema,
    metadata: {
      concurrentSafe: false,
      destructive: false,
      description: descriptor.description,
      name,
      needsApproval: true,
      readOnly: false,
      riskLevel: "medium",
      sideEffectScope: "session",
      timeoutMs: MCP_APP_PAGE_TOOL_CALL_TIMEOUT_MS,
    },
    permission: {
      permission: "mcp",
      reason: `MCP App page tool ${name} runs in ${input.serverName}'s app and asks the user there before it runs`,
      riskLevel: "medium",
      sideEffectScope: "session",
      needsApproval: true,
      patternSources: ["toolName", "input"],
      denyPriority: "beforeAsk",
      // An ephemeral page definition is never pinned by an "always allow" rule: every run asks.
      alwaysAsk: true,
      askOptions: { allowAlways: false },
    },
    resultBudget: {
      maxInlineBytes: 100_000,
      maxModelBytes: 50_000,
      strategy: "truncate" as const,
      preview: { direction: "head" as const },
    },
    timeout: {
      defaultMs: MCP_APP_PAGE_TOOL_CALL_TIMEOUT_MS,
      cleanupGraceMs: 5_000,
      allowCallOverride: false,
    },
    cancellation: {
      supported: true,
      cleanup: "bestEffort",
      userVisibleMessage: `App tool ${name} was cancelled`,
    },
    trace: {
      required: true,
      propagateToAdapters: true,
      recordInput: "summary",
      recordOutput: "summary",
    },
    handler: async (rawInput, context) => {
      if (!isRecord(rawInput)) return pageToolError("The tool arguments must be an object");
      let json: string;
      try {
        json = JSON.stringify(rawInput);
      } catch {
        return pageToolError("The tool arguments are not JSON");
      }
      if (json.length > MCP_APP_PAGE_TOOL_LIMITS.maxArgumentsJsonCharacters) {
        return pageToolError(
          `The tool arguments are over ${MCP_APP_PAGE_TOOL_LIMITS.maxArgumentsJsonCharacters} characters`,
        );
      }
      try {
        const result = await input.invoke.invoke({
          mountId: input.mountId,
          serverName: input.serverName,
          exposedName: name,
          arguments: rawInput,
          signal: context.abortSignal,
        });
        return boundMcpAppPageToolResult(result);
      } catch (error) {
        // A closed app, an old Host or a transport failure is an honest tool error, never a crash.
        return pageToolError(
          error instanceof Error && error.message
            ? error.message
            : "The app tool could not be called",
        );
      }
    },
    formatModelContent: (output) => {
      const result = boundMcpAppPageToolResult(output);
      const text = result.content.map((block) => block.text).join("\n\n");
      return result.isError ? `MCP App tool returned an error:\n${text}` : text;
    },
  };
}

function normalizeInputSchema(schema: Record<string, unknown>): JsonSchema {
  return {
    ...(schema as JsonSchema),
    type: "object",
    properties: isRecord(schema.properties) ? (schema.properties as JsonSchema["properties"]) : {},
  } as JsonSchema;
}

/**
 * Replaces one mount's page tools in the registry (an empty set removes them) and returns the
 * registered exposed names. A name another owner already holds refuses the whole publish.
 */
export function setMcpAppPageToolsInRegistry(
  registry: ToolRegistry,
  input: SetMcpAppPageToolsInput,
): string[] {
  const validated = validateMcpAppPageToolDescriptors(input.serverName, input.tools);
  const mounts = mountsOf(registry);
  const ownedElsewhere = new Set<string>();
  for (const [mountId, mounted] of mounts) {
    if (mountId === input.mountId) continue;
    for (const name of mounted.names) ownedElsewhere.add(name);
  }
  for (const descriptor of validated) {
    if (ownedElsewhere.has(descriptor.name)) {
      throw new Error(`Page tool "${descriptor.name}" is already registered by another open app`);
    }
    if (
      registry.has(descriptor.name) &&
      !mounts.get(input.mountId)?.names.includes(descriptor.name)
    ) {
      throw new Error(`Page tool "${descriptor.name}" collides with an existing tool`);
    }
  }
  const previous = mounts.get(input.mountId);
  if (previous) {
    for (const name of previous.names) registry.unregister(name);
  }
  const registered: string[] = [];
  for (const descriptor of validated) {
    registry.register(createPageToolEntry(input, descriptor), { silentDuplicateWarning: true });
    registered.push(descriptor.name);
  }
  if (registered.length > 0) {
    mounts.set(input.mountId, { serverName: input.serverName, names: Object.freeze(registered) });
  } else {
    mounts.delete(input.mountId);
  }
  return registered;
}

/** The exposed page-tool names one mount currently owns in this registry (empty when unmounted). */
export function listMcpAppPageToolsInRegistry(
  registry: ToolRegistry,
  mountId: string,
): readonly string[] {
  return mountsByRegistry.get(registry)?.get(mountId)?.names ?? [];
}
