/**
 * The agent-side owner of one task app's page-registered tools (specs/mcp-apps.md, row 1621,
 * "Agent-side owner"): every registration of a live mount is published to the task's session
 * through `IOrvletAgentService.setMcpAppPageTools`, and an approved model call coming back
 * over `onDynamicMcpAppPageToolInvoke` is answered with the bridge's own invoke (which asks
 * the user before the page runs) through `respondMcpAppPageToolInvoke`. Publishes are
 * serialized per mount so a slow older publish can never resurrect a removed set; a failed
 * publish is logged and the tools simply stay unoffered.
 */
import { useEffect, useMemo } from "react";
import type { IOrvletAgentService } from "@orvlet/services";
import { logger } from "@/logger.js";
import { mcpAppPageToolDescriptors, pageToolErrorResult } from "./mcpAppPageTools.js";
import type { McpAppPageToolsSource } from "./mcpAppNegotiatedPorts.js";

export type McpAppPageToolAgent = Pick<
  IOrvletAgentService,
  "setMcpAppPageTools" | "onDynamicMcpAppPageToolInvoke" | "respondMcpAppPageToolInvoke"
>;

export interface McpAppPageToolTaskTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  sessionId: string;
}

/**
 * The page-tools source of one task app, or undefined when this window's agent does not offer
 * the page-tool methods (an older Host or CLI): the capability is then never announced.
 */
export function mcpAppPageToolsSourceForTask(input: {
  agent: McpAppPageToolAgent;
  target: McpAppPageToolTaskTarget;
  serverName: string;
  log?: (message: string, details?: Record<string, unknown>) => void;
}): McpAppPageToolsSource | undefined {
  const { agent, target, serverName } = input;
  if (
    typeof agent.setMcpAppPageTools !== "function" ||
    typeof agent.onDynamicMcpAppPageToolInvoke !== "function" ||
    typeof agent.respondMcpAppPageToolInvoke !== "function"
  ) {
    return undefined;
  }
  const setPageTools = agent.setMcpAppPageTools.bind(agent);
  const respond = agent.respondMcpAppPageToolInvoke.bind(agent);
  const sessionTarget = {
    workspacePath: target.workspacePath,
    ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
    ...(target.remoteSessionId ? { remoteSessionId: target.remoteSessionId } : {}),
    sessionId: target.sessionId,
  };
  const log =
    input.log ??
    ((message: string, details?: Record<string, unknown>) =>
      logger.warn(`[mcp-app] ${message}`, details));
  // Publishes of one mount run in order; a failure drops that publish, never the chain.
  const publishChains = new Map<string, Promise<void>>();
  return {
    onToolsChanged: (tools, mountId) => {
      const descriptors = mcpAppPageToolDescriptors(tools);
      const publish = async () => {
        await setPageTools({ ...sessionTarget, mountId, serverName, tools: descriptors });
      };
      const chain = (publishChains.get(mountId) ?? Promise.resolve())
        .then(publish)
        .catch((error: unknown) => {
          log("could not publish the app's tools to the task", {
            server: serverName,
            toolCount: descriptors.length,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      publishChains.set(mountId, chain);
    },
    subscribeInvokes: (mountId, invoke) => {
      let subscription: { dispose(): void };
      try {
        subscription = agent.onDynamicMcpAppPageToolInvoke!(sessionTarget)((request) => {
          if (request.mountId !== mountId || request.serverName !== serverName) return;
          void (async () => {
            let result;
            try {
              result = await invoke(request.exposedName, request.arguments);
            } catch (error) {
              result = pageToolErrorResult(
                error instanceof Error && error.message
                  ? error.message
                  : "The app tool could not be called",
              );
            }
            try {
              await respond({ ...sessionTarget, requestId: request.requestId, result });
            } catch (error) {
              log("could not answer an app tool call", {
                server: serverName,
                tool: request.exposedName,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          })();
        });
      } catch (error) {
        log("could not subscribe to app tool calls", {
          server: serverName,
          error: error instanceof Error ? error.message : String(error),
        });
        return () => {};
      }
      return () => subscription.dispose();
    },
  };
}

/** The page-tools source of one task app tab; the target is read when the source is created. */
export function useMcpAppPageToolsSource(input: {
  agent: McpAppPageToolAgent;
  target: McpAppPageToolTaskTarget;
  serverName: string;
}): McpAppPageToolsSource | undefined {
  const { agent, serverName } = input;
  const { workspacePath, workspaceIdentity, remoteSessionId, sessionId } = input.target;
  return useMemo(
    () =>
      mcpAppPageToolsSourceForTask({
        agent,
        target: {
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          ...(remoteSessionId ? { remoteSessionId } : {}),
          sessionId,
        },
        serverName,
      }),
    [agent, remoteSessionId, serverName, sessionId, workspaceIdentity, workspacePath],
  );
}

/** The bridge part of one mount's connection that page-tool invokes route through. */
export interface McpAppPageToolConnection {
  mountId: string | null;
  pageTools: McpAppPageToolsSource | null;
  bridge: {
    invokePageTool(
      exposedName: string,
      args: unknown,
    ): Promise<import("./mcpAppPageTools.js").McpAppPageToolCallResult>;
  };
}

/**
 * Approved model calls of this mount's page tools come back through the bridge, which asks
 * the user before the page runs. The subscription dies with the connection; the bridge
 * teardown publishes the empty set that removes the tools.
 */
export function useMcpAppPageToolInvokes(connection: McpAppPageToolConnection | null): void {
  useEffect(() => {
    if (!connection?.mountId || !connection.pageTools?.subscribeInvokes) return;
    return connection.pageTools.subscribeInvokes(connection.mountId, (exposedName, args) =>
      connection.bridge.invokePageTool(exposedName, args),
    );
  }, [connection]);
}
