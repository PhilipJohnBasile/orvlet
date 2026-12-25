/**
 * Widening the command sandbox for one command or one turn (specs/command-sandbox.md, "Asking to run
 * outside the sandbox"; specs/request-permissions-tool.md). Pure: safe in every environment.
 */
import { isSandboxedCommandMode, type CommandSandboxState } from "./command-sandbox.js";

/** Whether the administrator allows running a command outside the sandbox (unset: yes). */
export function isLeavingSandboxAllowed(state: CommandSandboxState | undefined): boolean {
  const modes = state?.managedLimits?.modes;
  return !modes || modes.includes("full-access");
}

/** Pseudo tool name of the "run it again outside the sandbox" approval (specs/command-sandbox.md). */
export const SANDBOX_RETRY_TOOL_NAME = "SandboxRetry";

/**
 * Extra sandbox access the user granted for one turn through the RequestPermissions tool
 * (specs/request-permissions-tool.md). Folders become writable and hosts reachable for sandboxed
 * commands of that turn only.
 */
export interface TurnSandboxGrants {
  writableFolders: readonly string[];
  networkHosts: readonly string[];
}

/**
 * The state a sandboxed command of this turn runs with: granted hosts are added to the allowlist
 * (network `off` becomes `allowlist` with only the granted hosts; `on` needs nothing). Folders are
 * passed separately as granted writable roots.
 */
export function applyTurnSandboxGrants(
  state: CommandSandboxState | undefined,
  grants: TurnSandboxGrants | undefined,
): CommandSandboxState | undefined {
  if (!state || !grants || grants.networkHosts.length === 0) return state;
  if (!isSandboxedCommandMode(state.policy.mode) || state.policy.network === "on") return state;
  const allowedDomains = [...new Set([...(state.policy.allowedDomains ?? []), ...grants.networkHosts])];
  return {
    ...state,
    policy: {
      ...state.policy,
      network: "allowlist",
      allowedDomains,
      ...(state.policy.network === "off" ? { networkPresets: [] } : {}),
    },
  };
}
