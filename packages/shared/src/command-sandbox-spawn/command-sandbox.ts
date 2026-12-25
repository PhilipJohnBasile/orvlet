// Wraps a resolved spawn command so it runs inside the OS sandbox (specs/command-sandbox.md).

import type { CommandSandboxEnforcement, CommandSandboxNetwork } from "../command-sandbox.js";
import { homedir, tmpdir } from "node:os";
import { buildBubblewrapArgs } from "./bubblewrap-args.js";
import {
  bubblewrapPrivateStateArgs,
  findBubblewrapHostFolders,
  planBubblewrapPrivateStateMounts,
} from "./bubblewrap-private-state.js";
import {
  createPrivateStateRulesCache,
  orvletPrivateStateLocations,
  orvletStorageRoots,
} from "./private-state-rules.js";
import { planCommandSandboxPaths, type CommandSandboxPathPlan } from "./sandbox-paths.js";
import { SANDBOX_EXEC_PATH, buildSeatbeltProfile, seatbeltCommandPrefix } from "./seatbelt-profile.js";

export interface CommandSandboxWrapInput {
  enforcement: Exclude<CommandSandboxEnforcement, "none">;
  bubblewrapPath?: string;
  mode: "read-only" | "workspace-write";
  network: CommandSandboxNetwork;
  /** Loopback port of the network proxy for `allowlist`; absent means no network. */
  networkProxyPort?: number;
  workspaceRoot?: string;
  additionalWorkspaceRoots?: readonly string[];
  extraWritableRoots?: readonly string[];
  /** Turn grants (specs/request-permissions-tool.md): writable in both sandboxed modes. */
  grantedWritableRoots?: readonly string[];
  /** Folders that stay protected (a dry run's original project). */
  protectedRoots?: readonly string[];
  /** A private scratch folder that replaces the temporary folders and tool caches (a dry run). */
  privateTemporaryRoot?: string;
  /** Paths the command can neither read nor write (`orvlet sandbox --hide`). */
  hiddenPaths?: readonly string[];
  homeDir?: string;
  tmpDir?: string;
  platform?: NodeJS.Platform;
  /**
   * Deny rules for Orvlet's private state (private-state-rules.ts). When absent they are resolved
   * here for this user's locations (never a name-only subset), so every caller gets the full list.
   */
  privateStateRules?: readonly string[];
  /** Unix-domain sockets (absolute, resolved) the user allowed or denied (seatbelt; row 1898). */
  unixSockets?: { allow: readonly string[]; deny: readonly string[] };
}

const PRIVATE_STATE_RULES = createPrivateStateRulesCache();

export interface SandboxedSpawn {
  file: string;
  /** Arguments placed before the original file and its arguments. */
  prefixArgs: string[];
  paths: CommandSandboxPathPlan;
}

export async function prepareSandboxedSpawn(input: CommandSandboxWrapInput): Promise<SandboxedSpawn> {
  const paths = await planCommandSandboxPaths({
    mode: input.mode,
    workspaceRoot: input.workspaceRoot,
    additionalWorkspaceRoots: input.additionalWorkspaceRoots,
    extraWritableRoots: input.extraWritableRoots,
    grantedWritableRoots: input.grantedWritableRoots,
    protectedRoots: input.protectedRoots,
    privateTemporaryRoot: input.privateTemporaryRoot,
    ...(input.hiddenPaths ? { hiddenPaths: input.hiddenPaths } : {}),
    homeDir: input.homeDir,
    tmpDir: input.tmpDir,
    platform: input.platform,
  });
  if (input.enforcement === "seatbelt") {
    const privateStateRules = input.privateStateRules ?? (await PRIVATE_STATE_RULES.get(process.env, input.homeDir ?? homedir()));
    const profile = buildSeatbeltProfile({
      mode: input.mode,
      network: input.network,
      paths,
      ...(input.networkProxyPort !== undefined ? { networkProxyPort: input.networkProxyPort } : {}),
      privateStateRules,
      ...(input.unixSockets ? { unixSockets: input.unixSockets } : {}),
    });
    return { file: SANDBOX_EXEC_PATH, prefixArgs: seatbeltCommandPrefix(profile), paths };
  }
  if (!input.bubblewrapPath) {
    throw new Error("bubblewrap was selected but its path is unknown");
  }
  // bubblewrap mounts over Orvlet's private state as it exists when the command starts
  // (bubblewrap-private-state.ts), the Linux counterpart of the Seatbelt deny rules, including the
  // host folders the Seatbelt profile denies by name (terminal host, provider hosts, server socket).
  const home = input.homeDir ?? homedir();
  const hostFolders = await findBubblewrapHostFolders({
    temporaryFolders: [...(input.tmpDir ? [input.tmpDir] : []), tmpdir(), "/tmp", "/var/tmp"],
    storageRoots: orvletStorageRoots(process.env, home),
  });
  const privateStateArgs = bubblewrapPrivateStateArgs(
    planBubblewrapPrivateStateMounts({
      locations: orvletPrivateStateLocations(process.env, home),
      writableRoots: paths.writableRoots,
      hostFolders,
    }),
  );
  return {
    file: input.bubblewrapPath,
    prefixArgs: buildBubblewrapArgs({ network: input.network, paths, privateStateArgs }),
    paths,
  };
}
