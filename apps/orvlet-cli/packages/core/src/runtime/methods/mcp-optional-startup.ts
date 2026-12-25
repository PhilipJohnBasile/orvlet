// Optional MCP servers (specs/mcp-optional-servers-and-output-limits.md, "Optional servers"): the
// first turn waits for the required servers and at most the grace period of the optional ones;
// tools of optional servers that connect later are registered then.
import {
  MCP_DEFAULT_STARTUP_GRACE_MS,
  MCP_MAX_STARTUP_GRACE_MS,
  type McpConnectionSnapshot,
  type McpPort,
  type McpServerConfig,
} from "@orvlet/contracts";

const REQUIRED_SETTLED_POLL_MS = 100;

/** Grace period of the optional servers, or undefined when every server is required. */
export function optionalServersGraceMs(servers: Record<string, McpServerConfig>): number | undefined {
  let grace: number | undefined;
  for (const config of Object.values(servers)) {
    if (config.optional !== true || config.enabled === false) continue;
    const ms = Math.min(
      Math.max(0, config.startupGraceMs ?? MCP_DEFAULT_STARTUP_GRACE_MS),
      MCP_MAX_STARTUP_GRACE_MS,
    );
    grace = Math.max(grace ?? 0, ms);
  }
  return grace;
}

/**
 * Resolves with the connected tools once every required server settled and the grace period
 * passed, or with the full startup when that finishes first.
 */
export function startupWithGracePeriod(input: {
  port: McpPort;
  servers: Record<string, McpServerConfig>;
  graceMs: number;
  fullStartup: Promise<McpConnectionSnapshot>;
}): Promise<McpConnectionSnapshot> {
  const servers = Object.entries(input.servers).filter(([, config]) => config.enabled !== false);
  const startedAt = Date.now();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wake: (() => void) | undefined;
  const stop = () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    wake?.();
  };
  const full = input.fullStartup.then((value) => { stop(); return value; }, (error: unknown) => { stop(); throw error; });
  const partial = (async (): Promise<McpConnectionSnapshot> => {
    while (!stopped) {
      const statuses = await input.port.status();
      if (stopped) break;
      const ready = servers.every(([name, config]) => {
        if (statuses[name] && statuses[name]!.status !== "connecting") return true;
        const grace = Math.min(MCP_MAX_STARTUP_GRACE_MS, Math.max(0, config.startupGraceMs ?? MCP_DEFAULT_STARTUP_GRACE_MS));
        return config.optional === true && Date.now() - startedAt >= grace;
      });
      if (ready) return { statuses, tools: await input.port.listTools() };
      await new Promise<void>((resolve) => {
        wake = resolve;
        timer = setTimeout(resolve, REQUIRED_SETTLED_POLL_MS);
        timer.unref?.();
      });
    }
    return full;
  })();
  return Promise.race([full, partial]).finally(stop);
}
