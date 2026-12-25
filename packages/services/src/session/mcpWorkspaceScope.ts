import { existsSync } from "node:fs";
import { normalize } from "node:path";
import type { OrvletAgentMcpServer } from "@orvlet/shared";

function normalizePathForCompare(value: string): string {
  return normalize(value.trim()).replace(/[\\/]+$/, "");
}

function isFilesystemServer(
  server: OrvletAgentMcpServer,
): server is Extract<OrvletAgentMcpServer, { command: string }> {
  return (
    "command" in server &&
    server.name === "filesystem" &&
    server.args.some((arg) => arg.includes("@modelcontextprotocol/server-filesystem"))
  );
}

export function appendWorkspaceToFilesystemMcpServers(
  mcpServers: OrvletAgentMcpServer[] | undefined,
  workspacePath: string,
): OrvletAgentMcpServer[] | undefined {
  if (!mcpServers || mcpServers.length === 0) {
    return mcpServers;
  }

  const trimmedWorkspacePath = workspacePath.trim();
  if (!trimmedWorkspacePath || !existsSync(trimmedWorkspacePath)) {
    return mcpServers;
  }

  let changed = false;
  const workspaceKey = normalizePathForCompare(trimmedWorkspacePath);
  const nextServers = mcpServers.map((server) => {
    if (!isFilesystemServer(server)) {
      return server;
    }

    const hasWorkspace = server.args.some((arg) => normalizePathForCompare(arg) === workspaceKey);
    if (hasWorkspace) {
      return server;
    }

    changed = true;
    // The filesystem MCP in the user directory may be limited to a fixed directory.
    // It is not automatically granted workspace access, so the agent cannot write to the current project document.
    // "Access denied - path outside allowed directories". This occurs only when the path is present.
    // Do not persistently append the current workspace, to avoid a remote workspace being mistakenly injected into the local MCP.
    return {
      ...server,
      args: [...server.args, trimmedWorkspacePath],
    };
  });

  return changed ? nextServers : mcpServers;
}
