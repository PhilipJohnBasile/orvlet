// Sanitizes inherited environment variables and applies Orvlet's macOS Seatbelt private-state
// and workspace denyRead guard when launching an agent language server process (specs/lsp.md).

import { homedir } from "node:os";
import { sanitizeOrvletRuntimeEnv } from "@orvlet/shared";
import { compileDenyReadSeatbeltRules, privateStateGuardedLaunch } from "@orvlet/shared/command-sandbox-spawn";
import { currentOfflineModeState } from "@orvlet/shared/offline-guard";
import {
  applyShellEnvironmentSet,
  filterInheritedEnvironment,
  type ShellEnvironmentPolicy,
} from "@orvlet/shared/shell-environment";

export interface LspSpawnSandboxPolicy {
  /** Whether Orvlet's private-state deny rules apply (default true unless opted out). */
  privateStateGuard: boolean;
  /** Workspace `denyRead` entries from command sandbox settings. */
  denyRead?: readonly string[];
  /** Workspace shell environment policy (absent means default secret-scrubbing policy). */
  environmentPolicy?: ShellEnvironmentPolicy;
}

export function buildLspProcessEnv(
  rawEnv: NodeJS.ProcessEnv,
  specEnv: Readonly<Record<string, string>> | undefined,
  environmentPolicy?: ShellEnvironmentPolicy,
): Record<string, string> {
  const stringEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawEnv)) {
    if (typeof value === "string") stringEnv[key] = value;
  }
  const filtered = filterInheritedEnvironment(sanitizeOrvletRuntimeEnv(stringEnv), environmentPolicy).env;
  applyShellEnvironmentSet(filtered, environmentPolicy);
  return { ...filtered, ...specEnv };
}

export interface PrepareLspProcessLaunchInput {
  serverName: string;
  commandPath: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  useGuard: boolean;
  /** Workspace root used to anchor workspace-relative `denyRead` globs on macOS. */
  workspaceRoot?: string;
  /** Whether Orvlet's private-state deny rules apply (default true). */
  privateStateGuard?: boolean;
  /** Workspace `denyRead` entries to enforce alongside the private-state guard on macOS. */
  denyReadEntries?: readonly string[];
  /** Offline override (defaults to currentOfflineModeState()). */
  offline?: boolean;
  /** Platform override for tests. */
  platform?: NodeJS.Platform;
  /** Test seam: overrides `/usr/bin/sandbox-exec` path for missing-Seatbelt verification. */
  sandboxExecPath?: string;
}

export async function prepareLspProcessLaunch(
  input: PrepareLspProcessLaunchInput,
): Promise<{ file: string; args: string[] }> {
  if (!input.useGuard) return { file: input.commandPath, args: [...input.args] };
  const platform = input.platform ?? process.platform;
  if (platform !== "darwin") {
    return { file: input.commandPath, args: [...input.args] };
  }
  const includePrivateState = input.privateStateGuard !== false;
  const homeDir = input.env.HOME?.trim() || homedir();
  const denyReadRules = await compileDenyReadSeatbeltRules(input.denyReadEntries, {
    workspaceRoots: input.workspaceRoot ? [input.workspaceRoot] : [],
    homeDir,
  });
  const offline = input.offline ?? (currentOfflineModeState()?.isOffline() === true);
  return privateStateGuardedLaunch(input.commandPath, input.args, {
    subject: input.serverName,
    offline,
    includePrivateState,
    extraDenyRules: denyReadRules,
    platform,
    env: input.env,
    home: homeDir,
    ...(input.sandboxExecPath ? { sandboxExecPath: input.sandboxExecPath } : {}),
  });
}
