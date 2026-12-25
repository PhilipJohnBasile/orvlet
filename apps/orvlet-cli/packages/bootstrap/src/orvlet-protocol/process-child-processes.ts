import type { McpTrackedProcess } from "@orvlet/adapters";
import type { OrvletProcessChildProcessesResult } from "@orvlet/shared";
import { resolveOfficialPluginNameByHostMcpServerName } from "../app/official-plugin-definitions.js";

/**
 * `process/childProcesses`: arranges the MCP subprocesses registered in process memory into a protocol result.
 * It is only a hint (builtin host MCP → official plugin name); do not do any I/O; CPU/memory sampling is done by the desktop Host.
 */
export function listChildProcesses(
  tracked: readonly McpTrackedProcess[],
): OrvletProcessChildProcessesResult {
  return {
    processes: tracked.map((process) => {
      const pluginName =
        process.pluginName ??
        (process.mcpSource === "builtin"
          ? resolveOfficialPluginNameByHostMcpServerName(process.serverName)
          : undefined);
      return {
        pid: process.pid,
        serverName: process.serverName,
        mcpSource: process.mcpSource,
        ...(pluginName ? { pluginName } : {}),
      };
    }),
  };
}
