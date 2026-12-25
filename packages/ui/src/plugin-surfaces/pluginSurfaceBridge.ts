// What a plugin surface may do through the bridge (specs/plugin-surfaces.md): only the host-mediated
// actions its plugin declared, and of tool calls only its own plugin's storage and database.
// Everything else is refused before it leaves the renderer. Pure apart from the injected ports.
import {
  isPluginDatabaseToolName,
  PLUGIN_STORAGE_TOOL_OPS,
  pluginDatabaseRequestForToolCall,
  pluginStorageRequestForToolCall,
  type PluginDatabaseRequest,
  type PluginDatabaseResult,
  type PluginStorageRequest,
  type PluginStorageResult,
  type PluginSurfaceCapability,
  type PluginSurfaceKind,
} from "@orvlet/shared/plugin-surfaces";
import type { McpAppCallToolResult, McpAppHostAction } from "@/artifacts/mcpAppBridge.js";

export const PLUGIN_SURFACE_TOOL_REFUSED = "Plugin views can only use their plugin's storage and database.";

export const PLUGIN_SURFACE_APPROVAL_TEXT = "Runs in a sandbox without network or file access.";
export const PLUGIN_VIEW_APPROVAL_TEXT =
  "Runs in a sandbox without network or file access. It sees this call's input and result with secrets removed.";
export const PLUGIN_VIEWER_APPROVAL_TEXT =
  "Runs in a sandbox without network or file access. It sees this file's name and text with secrets removed.";

/**
 * The tab header: the sandbox sentence and, once the Host answered with the surface's declaration,
 * what the page can do (null while it loads).
 */
export function pluginSurfaceHeaderText(
  kind: PluginSurfaceKind,
  capabilities: readonly PluginSurfaceCapability[] | null,
): string {
  const base =
    kind === "view" ? PLUGIN_VIEW_APPROVAL_TEXT : kind === "viewer" ? PLUGIN_VIEWER_APPROVAL_TEXT : PLUGIN_SURFACE_APPROVAL_TEXT;
  return capabilities ? `${base} ${describePluginSurfaceCapabilities(capabilities)}` : base;
}

/**
 * The capabilities each bridge action needs ("Declared capabilities"): any one of them admits the
 * action. A tool call is then checked again by its name (`pluginSurfaceToolCapability`).
 */
export const PLUGIN_SURFACE_ACTION_CAPABILITY: Readonly<Record<McpAppHostAction, readonly PluginSurfaceCapability[]>> = {
  toolCalls: ["storage", "database"],
  openLinks: ["open-links"],
  messages: ["suggest-messages"],
};

/** The capability a bridge tool name needs, or null for a name no surface may call. */
export function pluginSurfaceToolCapability(name: string): PluginSurfaceCapability | null {
  if (Object.hasOwn(PLUGIN_STORAGE_TOOL_OPS, name)) return "storage";
  if (isPluginDatabaseToolName(name)) return "database";
  return null;
}

const refusalFor = (capability: PluginSurfaceCapability) => `The plugin did not declare ${capability} for this surface.`;

/**
 * The refusal for an action the surface did not declare, or null when it may use it. With a tool
 * name, a storage name needs `storage` and a database name `database`; other names are left to the
 * tool call, which refuses them.
 */
export function pluginSurfaceActionRefusal(
  capabilities: readonly PluginSurfaceCapability[],
  action: McpAppHostAction,
  toolName?: string,
): string | null {
  const needed = PLUGIN_SURFACE_ACTION_CAPABILITY[action];
  if (!needed.some((capability) => capabilities.includes(capability))) return refusalFor(needed[0]!);
  if (action !== "toolCalls" || toolName === undefined) return null;
  const capability = pluginSurfaceToolCapability(toolName);
  return capability === null || capabilities.includes(capability) ? null : refusalFor(capability);
}

/** Header phrases in canonical order; storage and database are both "keep its own data". */
const CAPABILITY_PHRASES: Readonly<Record<PluginSurfaceCapability, string>> = {
  storage: "keep its own data",
  database: "keep its own data",
  "open-links": "ask to open links",
  "suggest-messages": "suggest messages",
};

/** The header sentence that says what a surface can do. */
export function describePluginSurfaceCapabilities(capabilities: readonly PluginSurfaceCapability[]): string {
  const phrases = [
    ...new Set(
      (Object.keys(CAPABILITY_PHRASES) as PluginSurfaceCapability[])
        .filter((capability) => capabilities.includes(capability))
        .map((capability) => CAPABILITY_PHRASES[capability]),
    ),
  ];
  if (phrases.length === 0) return "It cannot keep data, open links or suggest messages.";
  const list = phrases.length === 1 ? phrases[0] : `${phrases.slice(0, -1).join(", ")} and ${phrases.at(-1)}`;
  return `It can only ${list}.`;
}

function errorResult(error: unknown): McpAppCallToolResult {
  return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
}

/**
 * Answers a surface's `tools/call`: the four storage names through `storage`, the two database
 * names through `database` (both name the tab's own plugin and surface), anything else refused.
 */
export async function handlePluginSurfaceToolCall(
  name: string,
  args: Record<string, unknown>,
  storage: (request: PluginStorageRequest) => Promise<PluginStorageResult>,
  database?: (request: PluginDatabaseRequest) => Promise<PluginDatabaseResult>,
): Promise<McpAppCallToolResult> {
  let call:
    | { kind: "storage"; request: PluginStorageRequest }
    | { kind: "database"; request: PluginDatabaseRequest }
    | null = null;
  try {
    const storageRequest = pluginStorageRequestForToolCall(name, args);
    if (storageRequest) call = { kind: "storage", request: storageRequest };
    const databaseRequest = storageRequest ? null : pluginDatabaseRequestForToolCall(name, args);
    if (databaseRequest) call = { kind: "database", request: databaseRequest };
  } catch (error) {
    return errorResult(error);
  }
  if (!call) return { isError: true, content: [{ type: "text", text: PLUGIN_SURFACE_TOOL_REFUSED }] };
  try {
    let result: PluginStorageResult | PluginDatabaseResult;
    if (call.kind === "storage") {
      result = await storage(call.request);
    } else {
      if (!database) throw new Error("Plugin databases are not available in this window.");
      result = await database(call.request);
    }
    return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
  } catch (error) {
    return errorResult(error);
  }
}
