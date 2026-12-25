import type { McpServerStatus, OrvletMcpServer, OrvletMcpServerStatusSnapshot } from "@orvlet/shared";

type MappedMcpServerStatus = {
  authorization?: OrvletMcpServerStatusSnapshot["authorization"];
  error?: string;
  failureKind?: OrvletMcpServerStatusSnapshot["failureKind"];
  serverRequestId?: string;
  stderrTail?: string;
  status: McpServerStatus;
};

function mapRuntimeStatusToUi(snapshot: OrvletMcpServerStatusSnapshot): MappedMcpServerStatus {
  switch (snapshot.status) {
    case "connected":
    case "connecting":
      return {
        authorization: snapshot.authorization,
        status: snapshot.status,
      };
    case "disconnected":
      return {
        authorization: snapshot.authorization,
        status: snapshot.status,
        error: snapshot.error,
        failureKind: snapshot.failureKind,
        serverRequestId: snapshot.serverRequestId,
      };
    case "failed":
      return {
        status: "error",
        error: snapshot.error,
        failureKind: snapshot.failureKind ?? "connection_failed",
        serverRequestId: snapshot.serverRequestId,
        ...(snapshot.stderrTail ? { stderrTail: snapshot.stderrTail } : {}),
      };
    case "disabled":
      return { status: "unknown", error: snapshot.error };
    case "untrusted":
      return {
        status: "unknown",
        error: snapshot.error ?? "Not started: project MCP servers need folder trust and your approval (Settings → MCP).",
        failureKind: snapshot.failureKind ?? "status_unavailable",
        serverRequestId: snapshot.serverRequestId,
      };
  }
}

export function mergeMcpServerStatusSnapshots(
  servers: OrvletMcpServer[],
  statuses: Record<string, OrvletMcpServerStatusSnapshot>,
  options: { markMissingConnectingAsError?: boolean } = {},
): OrvletMcpServer[] {
  const markMissingConnectingAsError = options.markMissingConnectingAsError ?? true;
  return servers.map((server) => {
    if (server.source !== "orvletagentmcp") {
      return server;
    }
    const snapshot = statuses[server.name];
    if (!snapshot) {
      if (markMissingConnectingAsError && server.enabled && server.status === "connecting") {
        return {
          ...server,
          // mcp/list Regular return but lack of current line, continue to save connecting It will allow the setup page to turn unlimited.
          status: "error",
          failureKind: "status_unavailable",
          toolCount: undefined,
        };
      }
      return server;
    }
    const mapped = mapRuntimeStatusToUi(snapshot);
    return {
      ...server,
      status: mapped.status,
      authorization: mapped.authorization,
      error: mapped.error,
      failureKind: mapped.failureKind,
      serverRequestId: mapped.serverRequestId,
      stderrTail: mapped.stderrTail,
      toolCount: snapshot.toolCount,
      changed: false,
      lastConnected:
        mapped.status === "connected" ? new Date(snapshot.updatedAt) : server.lastConnected,
    };
  });
}
