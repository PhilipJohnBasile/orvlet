/**
 * MCP user directory module - type and constant definitions
 */

import type { CliMcpSource, McpFileFormat } from "@orvlet/shared";

/**
 * MCP key names
 * - mcpServers: general JSON format directory (.agents/mcp.json)
 * - mcp.servers: orvlet CLI config.json format
 */
export type McpConfigKeyName = "mcpServers" | "mcp.servers";

export interface McpSourceDescriptor {
  source: CliMcpSource;
  configDirSegments: string[];
  fileName: string;
  format: McpFileFormat;
  configKeyName: McpConfigKeyName;
}

export const MCP_SOURCE_DESCRIPTORS: McpSourceDescriptor[] = [
  {
    source: "orvletagentmcp",
    configDirSegments: [".orvlet", "cli"],
    fileName: "config.json",
    format: "json",
    configKeyName: "mcp.servers",
  },
];

export function getSourceDescriptor(source: CliMcpSource): McpSourceDescriptor {
  const descriptor = MCP_SOURCE_DESCRIPTORS.find((item) => item.source === source);
  if (!descriptor) {
    throw new Error(`Unsupported MCP source: ${source}`);
  }
  return descriptor;
}
