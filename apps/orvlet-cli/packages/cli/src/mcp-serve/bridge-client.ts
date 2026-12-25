// The CLI's client of the local MCP bridge (specs/mcp-server-mode.md). One implementation serves the
// CLI and the IDE companion (specs/ide-companion.md): `@orvlet/shared/mcp-bridge-client`.
export {
  McpBridgeClientError,
  NOT_RUNNING_MESSAGE,
  callMcpBridge,
  readMcpBridgeFile,
  resolveMcpBridgeFilePath,
  type McpBridgeCallOptions,
  type McpBridgeClientErrorCode,
} from "@orvlet/shared/mcp-bridge-client";
