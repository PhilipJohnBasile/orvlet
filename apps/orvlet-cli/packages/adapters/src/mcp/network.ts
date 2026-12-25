import { accessSync, constants } from "node:fs";
import { delimiter, posix } from "node:path";
import { readOrvletToolEnvPassthroughEnv, sanitizeOrvletRuntimeEnv } from "@orvlet/shared";
import {
  applyShellEnvironmentSet,
  filterInheritedEnvironment,
  isRestoredEnvironmentVariableAllowed,
  type ShellEnvironmentPolicy,
} from "@orvlet/shared/shell-environment";
import { createNetworkProxyFetch } from "../network/proxy-fetch.js";
import { applyNetworkEgressEnv, type NetworkEgressEnvPolicy } from "../network/subprocess-env.js";

export type { NetworkEgressEnvPolicy };

export function buildMcpStdioEnv(options: {
  env?: NodeJS.ProcessEnv;
  network?: NetworkEgressEnvPolicy;
  /** Shell environment policy (specs/shell-environment-policy.md); absent means the default. */
  environmentPolicy?: ShellEnvironmentPolicy;
}): Record<string, string> {
  const sourceEnv = options.env ?? process.env;
  const inherited = filterInheritedEnvironment(
    sanitizeOrvletRuntimeEnv(filterStringEnv(sourceEnv)),
    options.environmentPolicy,
  ).env;
  const env = applyNetworkEgressEnv(inherited, { network: options.network, sourceEnv });
  for (const key of Object.keys(readOrvletToolEnvPassthroughEnv(sourceEnv))) {
    if (!isRestoredEnvironmentVariableAllowed(key, options.environmentPolicy, env[key])) delete env[key];
  }
  if (applyShellEnvironmentSet(env, options.environmentPolicy)) {
    applyNetworkEgressEnv(env, { network: options.network, sourceEnv, toolEnvPassthrough: false });
  }
  return prependRunningNodeDirectory(env);
}

export function createMcpTransportFetch(options: {
  env?: NodeJS.ProcessEnv;
  network?: NetworkEgressEnvPolicy;
}): typeof globalThis.fetch {
  return createNetworkProxyFetch({
    caCertFile: options.network?.caCertFile,
    env: options.env ?? process.env,
    httpProxy: options.network?.httpProxy,
    noProxy: options.network?.noProxy,
  });
}

function filterStringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") result[key] = value;
  }
  return result;
}

interface RunningNodePathOptions {
  execPath: string;
  isExecutable: (path: string) => boolean;
  platform: NodeJS.Platform;
}

const DEFAULT_RUNNING_NODE_PATH_OPTIONS: RunningNodePathOptions = {
  execPath: process.execPath,
  isExecutable: isExecutableFile,
  platform: process.platform,
};

function prependRunningNodeDirectory(
  env: Record<string, string>,
  options: RunningNodePathOptions = DEFAULT_RUNNING_NODE_PATH_OPTIONS,
): Record<string, string> {
  const pathApi = posix;
  const pathDelimiter = delimiter;
  const executableName = pathApi.basename(options.execPath).toLowerCase();
  if (executableName !== "node") {
    return env;
  }

  const pathKey = "PATH";
  const currentPath = env[pathKey] ?? "";
  const nodeDirectory = pathApi.dirname(options.execPath);
  const pathEntries = currentPath.split(pathDelimiter).filter(Boolean);
  if (pathEntries.some((entry) => arePathEntriesEqual(entry, nodeDirectory))) {
    return env;
  }

  if (pathEntries.some((entry) => options.isExecutable(pathApi.join(entry, "node")))) {
    return env;
  }

  // The remote Agent is started by ~/.orvlet/server/node, but that directory is not included in PATH
  // The plugin manifest's standard command is "node", so it cannot start MCP. Repeat the current Agent's Node
  // The directory keeps the plugins configured across local/SSH/Docker portable, while not overriding the environment the plugin is injected into.
  return {
    ...env,
    [pathKey]: currentPath ? `${nodeDirectory}${pathDelimiter}${currentPath}` : nodeDirectory,
  };
}

function arePathEntriesEqual(left: string, right: string): boolean {
  return posix.normalize(left) === posix.normalize(right);
}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
