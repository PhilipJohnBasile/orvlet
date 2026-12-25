/**
 * Page-registered tools for MCP Apps (specs/mcp-apps.md, "Sampling and page-registered tools",
 * row 1621). Pure: validates registrations and the page's tool results, namespaces every tool
 * under `mcpapp__<server>__` so a page can never shadow a built-in or MCP server tool, and owns
 * one mount's registry. The bridge handler asks the user and round-trips the call; the registry
 * lives and dies with the mount and is never persisted.
 */

export const MCP_APP_PAGE_TOOLS_EXTENSION = "orvlet/page-tools";
export const MCP_APP_PAGE_TOOL_METHODS = {
  register: "orvlet/page-tools/register",
  unregister: "orvlet/page-tools/unregister",
  /** Host → page: one approved invocation of a registered tool. */
  call: "orvlet/page-tools/call",
} as const;
export const MCP_APP_PAGE_TOOLS_MAX_TOOLS = 16;
export const MCP_APP_PAGE_TOOL_LIMITS = {
  maxDescriptionCharacters: 1_024,
  maxSchemaJsonCharacters: 8_192,
  maxArgumentsJsonCharacters: 65_536,
  maxResultBlocks: 16,
  maxResultCharacters: 32_000,
} as const;

const PAGE_TOOL_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

export interface McpAppPageTool {
  /** The name the page registered (never model-visible by itself). */
  name: string;
  /** The host-chosen model-visible name: `mcpapp__<server>__<name>`. */
  exposedName: string;
  description: string | null;
  inputSchema: Record<string, unknown>;
}

type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** One name part sanitized for a model-visible name, like the CLI's MCP names (`mcp__…`). */
export function mcpAppPageToolNamePart(name: string): string {
  const sanitized = name.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/_+/g, "_");
  return sanitized.length > 0 ? sanitized : "unknown";
}

/** The namespace prefix every tool of one server's apps is exposed under. */
export function mcpAppPageToolNamespace(serverName: string): string {
  return `mcpapp__${mcpAppPageToolNamePart(serverName)}__`;
}

/** One page tool in the MCP `Tool` descriptor shape an agent-side owner publishes to the model. */
export interface McpAppPageToolDescriptor {
  /** The exposed name; a model call by this name routes back to `invokePageTool`. */
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

/**
 * The model-visible descriptors of a mount's current set (specs/mcp-apps.md, "Agent-side
 * owner"): exactly what the agent-side owner publishes for the live app. The page
 * name never appears; the schema is the one the registry already validated.
 */
export function mcpAppPageToolDescriptors(tools: readonly McpAppPageTool[]): McpAppPageToolDescriptor[] {
  return tools.map((tool) => ({
    name: tool.exposedName,
    ...(tool.description !== null ? { description: tool.description } : {}),
    inputSchema: tool.inputSchema,
  }));
}

/** The model-visible name of one page tool; the mandatory prefix makes shadowing impossible. */
export function mcpAppPageToolExposedName(serverName: string, pageName: string): string {
  return `${mcpAppPageToolNamespace(serverName)}${mcpAppPageToolNamePart(pageName)}`;
}

/**
 * Validates `orvlet/page-tools/register { tools }`. The set is all-or-nothing: one invalid
 * tool, a duplicate page name, or two names exposing the same exposed name refuses everything.
 */
export function parsePageToolRegistration(
  params: Record<string, unknown>,
  serverName: string,
): Parsed<McpAppPageTool[]> {
  const rawTools = params.tools;
  if (!Array.isArray(rawTools) || rawTools.length > MCP_APP_PAGE_TOOLS_MAX_TOOLS) {
    return { ok: false, message: `register needs an array of at most ${MCP_APP_PAGE_TOOLS_MAX_TOOLS} tools` };
  }
  const tools: McpAppPageTool[] = [];
  const names = new Set<string>();
  const exposed = new Set<string>();
  for (const raw of rawTools) {
    if (!isRecord(raw)) return { ok: false, message: "Each tool is an object with name and inputSchema" };
    const { name, description, inputSchema } = raw;
    if (typeof name !== "string" || !PAGE_TOOL_NAME.test(name)) {
      return {
        ok: false,
        message: "Each tool needs a name of a letter followed by letters, digits, dashes or underscores (64 at most)",
      };
    }
    if (names.has(name)) return { ok: false, message: `Tool "${name}" is registered twice` };
    names.add(name);
    if (
      description !== undefined &&
      (typeof description !== "string" || description.length > MCP_APP_PAGE_TOOL_LIMITS.maxDescriptionCharacters)
    ) {
      return {
        ok: false,
        message: `Tool "${name}" needs a description of at most ${MCP_APP_PAGE_TOOL_LIMITS.maxDescriptionCharacters} characters`,
      };
    }
    if (!isPlainJsonObject(inputSchema) || inputSchema.type !== "object") {
      return { ok: false, message: `Tool "${name}" needs an object inputSchema` };
    }
    let schemaJson: string;
    try {
      schemaJson = JSON.stringify(inputSchema);
    } catch {
      return { ok: false, message: `Tool "${name}" has an inputSchema that is not JSON` };
    }
    if (schemaJson.length > MCP_APP_PAGE_TOOL_LIMITS.maxSchemaJsonCharacters) {
      return {
        ok: false,
        message: `Tool "${name}" has an inputSchema over ${MCP_APP_PAGE_TOOL_LIMITS.maxSchemaJsonCharacters} characters`,
      };
    }
    const exposedName = mcpAppPageToolExposedName(serverName, name);
    if (exposed.has(exposedName)) {
      return { ok: false, message: `Two tool names would both be exposed as "${exposedName}"` };
    }
    exposed.add(exposedName);
    tools.push({ name, exposedName, description: description ? (description as string) : null, inputSchema });
  }
  return { ok: true, value: tools };
}

/** Validates `orvlet/page-tools/unregister { names? }`. Null value: unregister everything. */
export function parsePageToolUnregistration(params: Record<string, unknown>): Parsed<string[] | null> {
  if (params.names === undefined) return { ok: true, value: null };
  if (!Array.isArray(params.names) || params.names.length > MCP_APP_PAGE_TOOLS_MAX_TOOLS) {
    return { ok: false, message: `unregister names at most ${MCP_APP_PAGE_TOOLS_MAX_TOOLS} tools` };
  }
  const names: string[] = [];
  for (const name of params.names) {
    if (typeof name !== "string" || !PAGE_TOOL_NAME.test(name)) {
      return { ok: false, message: "Every name to unregister must be a tool name the app registered" };
    }
    names.push(name);
  }
  return { ok: true, value: names };
}

/** One mount's page tools: the single owner of what is registered while the mount lives. */
export class McpAppPageToolRegistry {
  private tools: readonly McpAppPageTool[] = [];

  list(): readonly McpAppPageTool[] {
    return this.tools;
  }

  /** Replaces the whole set atomically (a new `register` supersedes the last one). */
  replace(tools: readonly McpAppPageTool[]): void {
    this.tools = Object.freeze([...tools]);
  }

  /** Removes the named page tools, or all when `names` is null. Unknown names are ignored. */
  remove(names: readonly string[] | null): void {
    this.tools = names === null ? [] : Object.freeze(this.tools.filter((tool) => !names.includes(tool.name)));
  }

  clear(): void {
    this.tools = [];
  }

  byExposedName(exposedName: string): McpAppPageTool | null {
    return this.tools.find((tool) => tool.exposedName === exposedName) ?? null;
  }
}

export interface McpAppPageToolCallResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

/** An honest error result for a caller of a page tool (never a guessed or partial success). */
export function pageToolErrorResult(message: string): McpAppPageToolCallResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

/** Validates the arguments of one invocation (host side): an object within the JSON bound. */
export function serializePageToolArguments(args: unknown): Parsed<Record<string, unknown>> {
  if (!isRecord(args)) return { ok: false, message: "The tool arguments must be an object" };
  let json: string;
  try {
    json = JSON.stringify(args);
  } catch {
    return { ok: false, message: "The tool arguments are not JSON" };
  }
  if (json.length > MCP_APP_PAGE_TOOL_LIMITS.maxArgumentsJsonCharacters) {
    return {
      ok: false,
      message: `The tool arguments are over ${MCP_APP_PAGE_TOOL_LIMITS.maxArgumentsJsonCharacters} characters`,
    };
  }
  return { ok: true, value: args };
}

/** A bounded preview of the arguments for the approval question; the full JSON when it fits. */
export function previewPageToolArguments(args: Record<string, unknown>): string {
  const json = JSON.stringify(args);
  return json.length <= 500 ? json : `${json.slice(0, 500)}… (${json.length} characters in total)`;
}

/** Validates what the page answered to `orvlet/page-tools/call`: bounded text blocks only. */
export function parsePageToolResult(value: unknown): Parsed<McpAppPageToolCallResult> {
  const limits = MCP_APP_PAGE_TOOL_LIMITS;
  if (!isRecord(value) || !Array.isArray(value.content)) {
    return { ok: false, message: "The app returned a result Orvlet cannot use" };
  }
  if (value.content.length === 0 || value.content.length > limits.maxResultBlocks) {
    return { ok: false, message: `The app returned a result with more than ${limits.maxResultBlocks} blocks` };
  }
  if (value.isError !== undefined && typeof value.isError !== "boolean") {
    return { ok: false, message: "The app returned a result Orvlet cannot use" };
  }
  const content: Array<{ type: "text"; text: string }> = [];
  let characters = 0;
  for (const block of value.content) {
    if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") {
      return { ok: false, message: "The app returned a result that is not text" };
    }
    characters += block.text.length;
    if (characters > limits.maxResultCharacters) {
      return { ok: false, message: `The app returned more than ${limits.maxResultCharacters} characters` };
    }
    content.push({ type: "text", text: block.text });
  }
  return { ok: true, value: { content, ...(value.isError ? { isError: true } : {}) } };
}

/** The approval question for one invocation of a page-registered tool. */
export function summarizePageToolCall(input: {
  serverName: string;
  tool: McpAppPageTool;
  args: Record<string, unknown>;
}): { title: string; description: string } {
  return {
    title: `Run ${input.tool.exposedName} from ${input.serverName}'s app?`,
    description:
      `The agent asks to run the tool "${input.tool.name}" that ${input.serverName}'s app registered, ` +
      `with these arguments: ${previewPageToolArguments(input.args)}. ` +
      "The app runs in its sandbox; its answer comes back as tool output.",
  };
}
