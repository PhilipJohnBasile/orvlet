// Debug adapters for one app session (specs/debugging.md "Ownership").

import { join } from "node:path";
import { DebugSessionManager, detectDebugAdapters } from "@orvlet/adapters/dap";
import type { Logger } from "@orvlet/contracts";

export interface CreateAppDebugPortOptions {
  storageRoot: string;
  env: NodeJS.ProcessEnv;
  logger?: Logger;
}

/**
 * Detects adapters (cached for the process; the only program it runs is the bounded debugpy
 * probe) and returns this session's manager, or undefined when no adapter is installed so the
 * Debug tool is not offered. The caller releases the manager when the session closes.
 */
export async function createAppDebugPort(options: CreateAppDebugPortOptions): Promise<DebugSessionManager | undefined> {
  const adapters = await detectDebugAdapters({
    userConfigPath: join(options.storageRoot, "dap.json"),
    env: options.env,
    ...(options.logger ? { logger: options.logger } : {}),
  });
  if (adapters.length === 0) return undefined;
  options.logger?.info("Debug adapters available", {
    event: "dap.adapters.detected",
    module: "bootstrap.debug",
    adapters: adapters.map((adapter) => adapter.name),
  });
  return new DebugSessionManager({ adapters, env: options.env, ...(options.logger ? { logger: options.logger } : {}) });
}
