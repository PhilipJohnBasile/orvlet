// The session side of MCP tool hooks (specs/hooks.md, "MCP tool hooks"): each hook call is a tool
// call of `mcp__<server>__<tool>` through this session's own tool executor, so permissions,
// approvals, the mode, the sandbox and command hooks apply exactly as for the model's calls.
import { getCurrentTraceContext } from "../deps.js";
import {
  createInMemoryHookRunner,
  createMcpToolHookRegistrations,
  type HookRunner,
  type McpToolHookCallPort,
} from "../../hooks/index.js";
import type { AgentRuntimeInternal } from "../internal.js";

function createRuntimeMcpToolHookPort(runtime: AgentRuntimeInternal): McpToolHookCallPort {
  return {
    async callTool(request) {
      if (runtime.taskDisabledMcpServers.has(request.serverName)) {
        return { ok: false, message: `The MCP server "${request.serverName}" is turned off for this task.` };
      }
      // The registered name of that server's tool (the adapter's own name spelling).
      const name = runtime.registry.list().find((candidate) => {
        const mcp = runtime.registry.getMetadata(candidate)?.mcpPresentation;
        return mcp?.serverName === request.serverName && mcp.toolName === request.toolName;
      });
      if (!name) {
        return { ok: false, message: `The MCP tool ${request.serverName}/${request.toolName} is not connected.` };
      }
      const result = await runtime.executor.execute(
        { id: request.toolCallId, name, input: request.arguments },
        {
          ...(request.signal ? { signal: request.signal } : {}),
          // Inherit the originating call's admitted set; the existing executor owns enforcement.
          ...(request.offeredToolNames === undefined ? {} : { offeredToolNames: request.offeredToolNames }),
          traceContext: getCurrentTraceContext() ?? runtime.rootTraceContext,
        },
      );
      if (!result.success) {
        return { ok: false, message: result.error?.message ?? "The MCP tool call failed." };
      }
      return { ok: true, output: result.output };
    },
  };
}

/**
 * Adds the user's MCP tool hooks to the session's hook runner. They follow `hooks.enabled`, and
 * run after the command hooks of the same event.
 */
export function withRuntimeMcpToolHooks(
  runtime: AgentRuntimeInternal,
  hookRunner: HookRunner | undefined,
  emitEvent: NonNullable<Parameters<typeof createInMemoryHookRunner>[0]>["emitEvent"],
): HookRunner | undefined {
  if (!runtime.config.hooks?.enabled || !runtime.config.mcpToolHooks) return hookRunner;
  const registrations = createMcpToolHookRegistrations(
    runtime.config.mcpToolHooks,
    createRuntimeMcpToolHookPort(runtime),
    runtime.config.hooks.timeoutMs,
  );
  if (registrations.length === 0) return hookRunner;
  const runner = hookRunner ?? createInMemoryHookRunner({ emitEvent, logger: runtime.logger });
  if (!("register" in runner) || typeof runner.register !== "function") {
    runtime.logger?.warn("MCP tool hooks were not registered: the hook runner is not extensible", {
      event: "hook.mcp_tool.unsupported_runner",
      module: "core.hooks",
    });
    return runner;
  }
  for (const registration of registrations) runner.register(registration);
  return runner;
}
