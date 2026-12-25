import type { PermissionPresentation } from "./permissionPresentationTypes.js";

/** MCP resource tools (specs/mcp-resources.md): name the server and the resource. */
export const MCP_RESOURCE_TOOL_NAMES: ReadonlySet<string> = new Set(["ReadMcpResource", "ListMcpResources"]);

const MAX_TARGET_CHARS = 300;

function readString(input: unknown, key: string): string | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/** The presentation of a ReadMcpResource / ListMcpResources request, or null for other tools. */
export function describeMcpResourceRequest(toolName: string, input: unknown): PermissionPresentation | null {
  if (!MCP_RESOURCE_TOOL_NAMES.has(toolName)) return null;
  const server = readString(input, "server");
  const uri = readString(input, "uri");
  return {
    category: "mcp",
    action:
      toolName === "ReadMcpResource"
        ? { id: "permission.action.mcpResourceRead", values: { server: server ?? "an MCP server" } }
        : { id: "permission.action.mcpResourceList", values: { server: server ?? "connected MCP servers" } },
    title: { id: "permission.title.generic" },
    risk: { id: "permission.risk.mcpResource" },
    targets: uri
      ? [
          {
            kind: "url",
            label: { id: "permission.target.resource" },
            value: uri.length > MAX_TARGET_CHARS ? `${uri.slice(0, MAX_TARGET_CHARS - 1)}…` : uri,
          },
        ]
      : [],
  };
}
