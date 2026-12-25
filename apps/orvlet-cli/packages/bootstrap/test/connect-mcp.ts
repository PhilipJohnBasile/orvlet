import type { FakeHost } from "./v4-host-harness.ts";

/** A turn offers only the MCP tools connected when it starts, so a test that needs them connects them first. */
export async function connectMcp(host: FakeHost, workspace: string, server: string): Promise<void> {
  const listed = await host.call("mcp/list", { workspace: { workspaceKey: workspace, workspacePath: workspace }, mode: "connect" });
  const status = (listed.result as { statuses?: Record<string, { status?: string }> } | undefined)?.statuses?.[server]?.status;
  if (status !== "connected") throw new Error(`MCP server ${server} is not connected: ${JSON.stringify(listed)}`);
}
