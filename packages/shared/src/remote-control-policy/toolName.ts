/** Tool ids read better without the MCP prefix: `mcp__server__tool` → "server: tool". */
export function formatAgentManagerToolName(toolName: string): string {
  const match = /^mcp__(.+?)__(.+)$/.exec(toolName);
  return match ? `${match[1]}: ${match[2]}` : toolName;
}
