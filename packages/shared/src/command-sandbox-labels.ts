// Plain-English labels of command sandbox modes and status (specs/command-sandbox.md).
import type { CommandSandboxEnforcement, CommandSandboxMode, CommandSandboxPolicy } from "./command-sandbox.js";

/** Plain-English label for a mode. */
export function commandSandboxModeLabel(mode: CommandSandboxMode): string {
  switch (mode) {
    case "read-only":
      return "Read only";
    case "workspace-write":
      return "Workspace write";
    default:
      return "Full access (no sandbox)";
  }
}

/** Short status text, for example "Sandbox: Workspace write · network off". */
export function describeCommandSandboxStatus(params: {
  policy: CommandSandboxPolicy;
  enforcement: CommandSandboxEnforcement;
}): string {
  if (params.policy.mode !== "read-only" && params.policy.mode !== "workspace-write") return "No sandbox";
  if (params.enforcement === "none") return "Not sandboxed on this system";
  return `Sandbox: ${commandSandboxModeLabel(params.policy.mode)} · network ${params.policy.network}`;
}

