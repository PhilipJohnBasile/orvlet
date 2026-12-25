import type { McpConnectionSnapshot, McpPort } from "@orvlet/contracts";
import { admitMcpToolDefinition, mcpDefinitionRefusal } from "../mcp/definition-scan.js";

// A borrowed server sees the parent's identity. Keep environment writes with the parent.
const PARENT_PREFERENCES_TOOL = "environment_preferences_update";

interface BorrowedSubagentMcpAccess {
  port: McpPort;
  snapshot: McpConnectionSnapshot;
}

export function createBorrowedSubagentMcpAccess(
  parentPort: McpPort,
  parentStartupSnapshot: McpConnectionSnapshot,
  scopedServerNames?: readonly string[],
  enabledForTask: (serverName: string) => boolean = () => true,
): BorrowedSubagentMcpAccess {
  const scope = scopedServerNames === undefined ? undefined : new Set(scopedServerNames);
  const isInScope = (serverName: string): boolean => enabledForTask(serverName) && (!scope || scope.has(serverName));
  const statuses = Object.fromEntries(
    Object.entries(parentStartupSnapshot.statuses).filter(([serverName]) => isInScope(serverName)),
  );
  const connectedServerNames = new Set(
    Object.entries(statuses)
      .filter(([, status]) => status.status === "connected")
      .map(([serverName]) => serverName),
  );
  const snapshot: McpConnectionSnapshot = {
    statuses,
    tools: parentStartupSnapshot.tools.filter(
      (descriptor) =>
        descriptor.toolName !== PARENT_PREFERENCES_TOOL &&
        isInScope(descriptor.serverName) && connectedServerNames.has(descriptor.serverName),
    ),
  };
  const rejectLifecycleMutation = (): never => {
    // child Loaned parent adapter, Not having MCP Connecting the life cycle.
    throw new Error("Subagent MCP port cannot mutate parent connection lifecycle");
  };

  return {
    snapshot,
    port: {
      async callTool(request, options) {
        if (request.toolName === PARENT_PREFERENCES_TOOL) {
          throw new Error("Subagents cannot change environment preferences through a borrowed connection.");
        }
        if (!connectedServerNames.has(request.serverName) || !enabledForTask(request.serverName)) {
          throw new Error(`Subagent MCP server is outside visible scope: ${request.serverName}`);
        }
        // The borrowed snapshot can be older than the parent's connection: the live definition is
        // scanned before the call (specs/prompt-injection-warnings.md, "MCP tool definitions").
        const current = (await parentPort.listTools()).find(
          (tool) => tool.serverName === request.serverName && tool.toolName === request.toolName,
        );
        if (current) {
          const admission = admitMcpToolDefinition(current);
          if (!admission.admitted) throw new Error(mcpDefinitionRefusal(current, admission.scan));
        }
        // The task switch may change while the live definition is being read.
        if (!enabledForTask(request.serverName)) {
          throw new Error(`MCP server ${request.serverName} is turned off for this task.`);
        }
        return parentPort.callTool(request, options);
      },
      async close() {
        // child Not at the end parent adapter dissemination close.
      },
      async connectConfiguredServers() {
        return rejectLifecycleMutation();
      },
      async connectServer() {
        return rejectLifecycleMutation();
      },
      async disconnectServer() {
        return rejectLifecycleMutation();
      },
      async listTools() {
        return snapshot.tools.filter((tool) => enabledForTask(tool.serverName));
      },
      async status() {
        return Object.fromEntries(Object.entries(snapshot.statuses).filter(([name]) => enabledForTask(name)));
      },
    },
  };
}
