import { loadSessionExtensions } from "../extensions/index.js";
import type { AppConstructionAccessors } from "./app-construction-accessors.js";
import { isAppSafeMode } from "./safe-mode.js";

export function loadAppSessionExtensions(ports: AppConstructionAccessors) {
  const options = ports.options();
  // Safe mode (specs/safe-mode.md) loads no extension.
  if (isAppSafeMode(options)) return Promise.resolve(undefined);
  const logger = ports.logger();
  const sessionId = ports.sessionId();
  const workingDirectory = ports.workingDirectory();
  const pluginOutcome = ports.pluginOutcome();
  const extensionWorkspaceIdentity = options.runtimeConfig?.memory?.workspaceIdentity?.toString().trim();
  return loadSessionExtensions({
    env: options.env ?? process.env,
    logger,
    sessionId,
    // Bounds every step of an extension model's reply (specs/extensions-model-providers.md).
    modelStreamIdleTimeoutMs: ports.configResult().config.modelStream.idleTimeoutMs,
    workspacePath: workingDirectory,
    ...(extensionWorkspaceIdentity ? { workspaceIdentity: extensionWorkspaceIdentity } : {}),
    plugins: pluginOutcome.plugins.map((plugin) => ({
      id: plugin.id,
      rootPath: plugin.rootPath,
      enabled: plugin.enabled,
    })),
  });
}
