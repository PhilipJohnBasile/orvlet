import { readOrvletToolEnvPassthroughEnv, sanitizeOrvletRuntimeEnvInPlace } from "@orvlet/shared";
import {
  applyShellEnvironmentSet,
  filterInheritedEnvironment,
  isRestoredEnvironmentVariableAllowed,
  type ShellEnvironmentPolicy,
} from "@orvlet/shared/shell-environment";
import { applyNetworkEgressEnv, type NetworkEgressEnvPolicy } from "../network/subprocess-env.js";
import {
  resolveEffectiveBashShellSelection,
  type BashShellProvider,
} from "./bash-shell-provider.js";
import { applyExecutionTextEnv } from "./outputEncoding.js";
import type {
  ExecutionCommand,
  ExecutionEnvOverlay,
  ExecutionShellDialect,
} from "@orvlet/contracts";

export interface ResolvedSpawnCommand {
  args: string[];
  cwdDialect: ExecutionShellDialect;
  envOverlay?: Record<string, string>;
  file: string;
  shell: boolean | string;
  usesLoginShell?: boolean;
}

export function buildExecutionEnv(
  overlay?: ExecutionEnvOverlay,
  options: {
    network?: NetworkEgressEnvPolicy;
    platform?: NodeJS.Platform;
    processEnv?: NodeJS.ProcessEnv;
    /**
     * Shell environment policy (specs/shell-environment-policy.md). Absent means the default:
     * inherit everything except secret-looking variables.
     */
    environmentPolicy?: ShellEnvironmentPolicy;
  } = {},
): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform;
  const sourceEnv = options.processEnv ?? process.env;
  let env: Record<string, string> = {};

  if (overlay?.base !== "empty") {
    for (const [key, value] of Object.entries(sourceEnv)) {
      if (value !== undefined) {
        env[key] = value;
      }
    }
    // Bash/tool The process cannot be inherited directly when operating NODE_ENV, http_proxy or the certificate variable.
    // The network variables will applyNetworkEgressEnv from the Orvlet Recovery of internal storage, avoid app/provider It is contaminated first when operating.
    sanitizeOrvletRuntimeEnvInPlace(env);
    // Only the inherited base is filtered; Orvlet's own variables and the request overlay follow.
    env = filterInheritedEnvironment(env, options.environmentPolicy).env;
  }

  applyExecutionTextEnv(env, platform);

  applyNetworkEgressEnv(env, {
    network: options.network,
    platform,
    sourceEnv,
    toolEnvPassthrough: overlay?.base !== "empty",
  });
  if (overlay?.base !== "empty") {
    // The pass-through restores variables Orvlet removed from its own environment; it must not
    // bring back a name the shell environment policy removes.
    for (const key of Object.keys(readOrvletToolEnvPassthroughEnv(sourceEnv))) {
      if (!isRestoredEnvironmentVariableAllowed(key, options.environmentPolicy, env[key])) delete env[key];
    }
  }

  if (applyShellEnvironmentSet(env, options.environmentPolicy)) {
    // Authored literals replace inherited/restored values. Managed encoding/network controls are
    // then reapplied without replaying the inherited tool passthrough over the explicit map.
    applyExecutionTextEnv(env, platform);
    applyNetworkEgressEnv(env, { network: options.network, platform, sourceEnv, toolEnvPassthrough: false });
  }

  for (const key of overlay?.unset ?? []) {
    deleteEnvKey(env, key, platform);
  }

  for (const [key, value] of Object.entries(overlay?.set ?? {})) {
    setEnvKey(env, key, value, platform);
  }

  return env;
}

export function resolveExecutionCommand(
  command: ExecutionCommand,
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    exists?: (path: string) => boolean;
    platform?: NodeJS.Platform;
    resolvedShell?: ResolvedSpawnCommand;
  } = {},
): ResolvedSpawnCommand {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;

  if (command.mode === "shell") {
    if (options.resolvedShell) {
      return applyResolvedShellCommand(options.resolvedShell, command.command);
    }

    if (command.shellProfile === "posix-bash") {
      const resolution = resolveEffectiveBashShellSelection({
        env,
        exists: options.exists,
        override: command.shellOverride,
        platform,
      });
      if (resolution.provider) {
        return createShellProviderCommand(resolution.provider, command.command);
      }
    }

    return {
      args: [],
      cwdDialect: defaultCwdDialect(platform),
      file: command.command,
      shell: resolveShell(command.shell),
    };
  }

  return {
    args: command.args ?? [],
    cwdDialect: "posix",
    file: command.file,
    shell: false,
  };
}

function createShellProviderCommand(
  provider: BashShellProvider,
  command: string,
): ResolvedSpawnCommand {
  return {
    args: ["-c", "-l", command],
    cwdDialect: provider.dialect,
    envOverlay: provider.envOverlay,
    file: provider.file,
    shell: provider.shell,
    usesLoginShell: true,
  };
}

export function setResolvedShellLoginMode(
  resolved: ResolvedSpawnCommand,
  useLoginShell: boolean,
): ResolvedSpawnCommand {
  if (resolved.shell !== false || resolved.args[0] !== "-c") return resolved;
  if (resolved.usesLoginShell !== true) return resolved;

  const command = resolved.args.at(-1) ?? "";
  return {
    ...resolved,
    args: useLoginShell ? ["-c", "-l", command] : ["-c", command],
  };
}

export function applyResolvedShellCommand(
  resolved: ResolvedSpawnCommand,
  command: string,
): ResolvedSpawnCommand {
  if (resolved.shell === false && resolved.args[0] === "-c" && resolved.usesLoginShell === true) {
    const useLoginShell = resolved.args[1] === "-l";
    return {
      ...resolved,
      args: useLoginShell ? ["-c", "-l", command] : ["-c", command],
    };
  }

  return {
    ...resolved,
    args: [],
    file: command,
  };
}

export const applyResolvedShellCommandForTest = applyResolvedShellCommand;

export function defaultCwdDialect(_platform?: NodeJS.Platform): ExecutionShellDialect {
  return "posix";
}

function resolveShell(shell: true | string | undefined): true | string {
  if (typeof shell === "string") return shell;
  return true;
}

function setEnvKey(
  env: Record<string, string>,
  key: string,
  value: string,
  platform: NodeJS.Platform,
): void {
  deleteEnvKey(env, key, platform);
  env[key] = value;
}

function deleteEnvKey(env: Record<string, string>, key: string, _platform: NodeJS.Platform): void {
  delete env[key];
}
