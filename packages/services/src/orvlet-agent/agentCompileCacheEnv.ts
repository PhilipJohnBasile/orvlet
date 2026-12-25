import { join } from "node:path";

/** Set together with NODE_COMPILE_CACHE; the agent bundle removes both from its own environment at startup. */
export const AGENT_COMPILE_CACHE_SCRUB_ENV = "ORVLET_NODE_COMPILE_CACHE_SCRUB";

/**
 * Node's V8 compile cache for an agent bundle that this Host runs with Electron's or Node's own
 * runtime (specs/standalone-desktop.md, "Agent startup compile cache"). The cache lives in the local
 * data root; nothing is fetched or uploaded. NODE_COMPILE_CACHE must be in the environment before
 * the bundle is loaded, because a cache enabled from inside a script does not cover that script.
 * The agent removes it again at startup so the commands it runs never inherit it. A user's own
 * NODE_COMPILE_CACHE or NODE_DISABLE_COMPILE_CACHE is left alone, and other commands (a SEA binary,
 * tsx from source, a configured command) get nothing.
 */
export function buildAgentCompileCacheEnv(
  command: { command: string; env?: Record<string, string> },
  options: { dataRootDir: string; execPath?: string; env?: NodeJS.ProcessEnv },
): Record<string, string> {
  const env = options.env ?? process.env;
  const execPath = options.execPath ?? process.execPath;
  if (command.command !== execPath) return {};
  if (env.NODE_COMPILE_CACHE !== undefined || env.NODE_DISABLE_COMPILE_CACHE !== undefined) return {};
  if (command.env?.NODE_COMPILE_CACHE !== undefined) return {};
  return {
    NODE_COMPILE_CACHE: join(options.dataRootDir, "cache", "node-compile-cache"),
    [AGENT_COMPILE_CACHE_SCRUB_ENV]: "1",
  };
}
