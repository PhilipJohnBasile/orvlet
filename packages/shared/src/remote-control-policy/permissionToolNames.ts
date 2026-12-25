// Tool names that carry their source: MCP tools (`mcp__<server>__<tool>`) and extension tools
// (`ext__<extension>__<tool>`, specs/extensions.md).

export function splitMcpToolName(toolName: string): { server: string; tool: string } | null {
  if (!toolName.startsWith("mcp__")) return null;
  const rest = toolName.slice("mcp__".length);
  const separator = rest.indexOf("__");
  if (separator <= 0) return { server: rest, tool: rest };
  return { server: rest.slice(0, separator), tool: rest.slice(separator + 2) };
}

export function splitExtensionToolName(toolName: string): { extension: string; tool: string } | null {
  if (!toolName.startsWith("ext__")) return null;
  const rest = toolName.slice("ext__".length);
  const separator = rest.indexOf("__");
  if (separator <= 0 || separator + 2 >= rest.length) return null;
  return { extension: rest.slice(0, separator), tool: rest.slice(separator + 2) };
}
