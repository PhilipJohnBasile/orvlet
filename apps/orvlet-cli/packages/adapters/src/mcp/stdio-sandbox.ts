// Per-server command sandbox of a stdio MCP server (specs/mcp-sandbox.md): the server process is
// started through the same Seatbelt/bubblewrap wrapper as sandboxed Bash commands
// (specs/command-sandbox.md), with the server's own folder and network grants. Unsandboxed
// third-party stdio servers on macOS still run under Orvlet's deny-only Seatbelt private-state
// guard (and workspace denyRead rules) so they cannot read Orvlet credentials or mutate settings.

import { homedir } from "node:os";
import { applyManagedSandboxRequirements, type ManagedRequirements } from "@orvlet/shared/managed-requirements";
import {
  compileDenyReadSeatbeltRules,
  createPrivateStateRulesCache,
  prepareSandboxedSpawn,
  privateStateGuardedLaunch,
} from "@orvlet/shared/command-sandbox-spawn";
import type { McpServerSandbox } from "@orvlet/shared/mcp-sandbox";
import type { CommandSandboxEnforcement } from "@orvlet/shared/command-sandbox";

const PRIVATE_STATE_RULES = createPrivateStateRulesCache();

export interface McpStdioSpawn {
  command: string;
  args: string[];
  /** The mode the server runs in, or undefined when it is not sandboxed. */
  sandboxMode?: "read-only" | "workspace-write";
  /** True when the deny-only Seatbelt private-state/denyRead guard wrapped an unsandboxed server. */
  privateStateGuarded?: boolean;
}

/**
 * The sandbox a server runs with: its own setting, clamped to the administrator's requirements; a
 * server without one runs unconfined unless the requirements do not allow Full access, in which case
 * it gets the least permissive allowed mode (specs/managed-policy.md).
 */
export function effectiveMcpServerSandbox(
  sandbox: McpServerSandbox | undefined,
  requirements: ManagedRequirements | null | undefined,
): McpServerSandbox | undefined {
  const requested = sandbox
    ? { mode: sandbox.mode, network: sandbox.network ?? "off" }
    : { mode: "full-access" as const, network: "on" as const };
  const clamped = applyManagedSandboxRequirements(requirements, { ...requested, autoApprove: false });
  if (clamped.mode === "full-access") return undefined;
  return {
    mode: clamped.mode,
    // Stdio servers get no allowlist proxy: allowlist counts as off.
    network: clamped.network === "on" ? "on" : "off",
    ...(sandbox?.writableFolders?.length ? { writableFolders: sandbox.writableFolders } : {}),
  };
}

export async function prepareMcpStdioSpawn(input: {
  command: string;
  args: readonly string[];
  sandbox: McpServerSandbox | undefined;
  workspaceRoot?: string;
  /** Apply Orvlet's deny-only macOS Seatbelt private-state guard when no explicit sandbox is set (default true). */
  privateStateGuard?: boolean;
  /** Workspace denyRead entries to enforce alongside Seatbelt rules on macOS. */
  denyReadEntries?: readonly string[];
  /** Whether Work offline mode is active (adds offline network deny rules inside Seatbelt). */
  offline?: boolean;
  /** Process environment used to resolve Orvlet private-state locations. */
  env?: NodeJS.ProcessEnv;
  /** Platform override for tests. */
  platform?: NodeJS.Platform;
  /** Test seam: overrides `/usr/bin/sandbox-exec` path for missing-Seatbelt verification. */
  sandboxExecPath?: string;
  enforcement: () => Promise<CommandSandboxEnforcement>;
  bubblewrapPath: () => Promise<string | undefined>;
}): Promise<McpStdioSpawn> {
  const platform = input.platform ?? process.platform;
  const env = input.env ?? process.env;
  const homeDir = env.HOME?.trim() || homedir();
  const denyReadRules =
    platform === "darwin"
      ? await compileDenyReadSeatbeltRules(input.denyReadEntries, {
          workspaceRoots: input.workspaceRoot ? [input.workspaceRoot] : [],
          homeDir,
        })
      : [];

  if (!input.sandbox) {
    const usePrivateState = input.privateStateGuard !== false;
    if (platform === "darwin" && (usePrivateState || denyReadRules.length > 0)) {
      const enforcement = await input.enforcement();
      if (enforcement !== "seatbelt") {
        throw new Error(
          usePrivateState
            ? "The private-state guard is required on this Mac but sandbox-exec is not available; MCP server was not run."
            : "Deny-read rules need sandbox-exec, which is not available on this Mac; MCP server was not run.",
        );
      }
      const guarded = await privateStateGuardedLaunch(input.command, input.args, {
        subject: "MCP server",
        offline: input.offline === true,
        includePrivateState: usePrivateState,
        extraDenyRules: denyReadRules,
        platform,
        env,
        home: homeDir,
        ...(input.sandboxExecPath ? { sandboxExecPath: input.sandboxExecPath } : {}),
      });
      return {
        command: guarded.file,
        args: guarded.args,
        privateStateGuarded: true,
      };
    }
    return { command: input.command, args: [...input.args] };
  }
  const enforcement = await input.enforcement();
  if (enforcement === "none") {
    // Fail closed: a server the user (or administrator) confined never starts unconfined.
    throw new Error(
      "This MCP server is set to run in the command sandbox, which this system cannot enforce, so it was not started.",
    );
  }
  const privateStateRules =
    enforcement === "seatbelt"
      ? [...(await PRIVATE_STATE_RULES.get(env, homeDir)), ...denyReadRules]
      : undefined;
  const sandboxed = await prepareSandboxedSpawn({
    enforcement,
    bubblewrapPath: await input.bubblewrapPath(),
    mode: input.sandbox.mode,
    network: input.sandbox.network ?? "off",
    homeDir,
    platform,
    ...(privateStateRules ? { privateStateRules } : {}),
    ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
    ...(input.sandbox.writableFolders?.length ? { grantedWritableRoots: input.sandbox.writableFolders } : {}),
  });
  return {
    command: sandboxed.file,
    args: [...sandboxed.prefixArgs, input.command, ...input.args],
    sandboxMode: input.sandbox.mode,
  };
}
