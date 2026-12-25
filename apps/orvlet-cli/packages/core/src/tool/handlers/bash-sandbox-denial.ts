// Heuristic detection of command sandbox denials in a failed command's output (specs/command-sandbox.md,
// "Denials"). Seatbelt's kernel log is not read; only the command's own stdout/stderr text.

import type { CommandSandboxMode, CommandSandboxNetwork } from "@orvlet/shared/command-sandbox";
import { commandSandboxModeLabel } from "@orvlet/shared/command-sandbox-labels";

export type CommandSandboxDenialKind = "filesystem" | "network" | "startup";

export interface CommandSandboxDenial {
  kind: CommandSandboxDenialKind;
  /** The output line that matched, trimmed to a readable length. */
  evidence: string;
}

const STARTUP_PATTERNS = [/^sandbox-exec:/mu, /^bwrap:/mu];
const FILESYSTEM_PATTERNS = [
  /Operation not permitted/iu,
  /\bEPERM\b/u,
  /Read-only file system/iu,
  /\bEROFS\b/u,
];
const NETWORK_PATTERNS = [
  /Could not resolve host/iu,
  /\bENOTFOUND\b/u,
  /\bEAI_AGAIN\b/u,
  /getaddrinfo/iu,
  /Network is unreachable/iu,
  /Couldn't connect to server/iu,
  /Failed to connect to/iu,
  /nodename nor servname provided/iu,
  /Temporary failure in name resolution/iu,
  /Name or service not known/iu,
  /\bENETUNREACH\b/u,
];

export function detectCommandSandboxDenial(input: {
  exitCode?: number;
  output: string;
  network: CommandSandboxNetwork;
}): CommandSandboxDenial | undefined {
  if (input.exitCode === 0) return undefined;
  const text = input.output;
  const startup = firstMatch(text, STARTUP_PATTERNS);
  if (startup) return { kind: "startup", evidence: startup };
  const filesystem = firstMatch(text, FILESYSTEM_PATTERNS);
  if (filesystem) return { kind: "filesystem", evidence: filesystem };
  if (input.network !== "on") {
    const network = firstMatch(text, NETWORK_PATTERNS);
    if (network) return { kind: "network", evidence: network };
  }
  return undefined;
}

function firstMatch(text: string, patterns: readonly RegExp[]): string | undefined {
  for (const line of text.split(/\r?\n/u)) {
    if (patterns.some((pattern) => pattern.test(line))) {
      const trimmed = line.trim();
      return trimmed.length > 200 ? `${trimmed.slice(0, 197)}...` : trimmed;
    }
  }
  return undefined;
}

/** Note appended to a sandboxed command's error output; read by both the user and the model. */
export function formatCommandSandboxDenialNote(input: {
  denial: CommandSandboxDenial;
  mode: Exclude<CommandSandboxMode, "full-access">;
  network: CommandSandboxNetwork;
}): string {
  const label = commandSandboxModeLabel(input.mode);
  if (input.denial.kind === "startup") {
    return [
      `[Command sandbox] The sandbox could not start, so the command did not run (${input.denial.evidence}).`,
      "Orvlet does not run it outside the sandbox on its own. To run it without the sandbox, call Bash again with dangerouslyDisableSandbox: true; the user will be asked to approve.",
    ].join("\n");
  }
  const what =
    input.denial.kind === "network"
      ? input.network === "allowlist"
        ? "Only hosts in the project's network allowlist are reachable, and only through the proxy in HTTP_PROXY/HTTPS_PROXY; tools that ignore those variables cannot connect"
        : "Network access is off in the command sandbox"
      : input.mode === "read-only"
        ? "The command sandbox allows writes only to temporary folders"
        : "The command sandbox allows writes only inside the workspace, temporary folders and tool caches";
  return [
    `[Command sandbox: ${label}, network ${input.network}] This command may have been blocked by the sandbox. ${what} (${input.denial.evidence}).`,
    "If the command needs this access, call Bash again with the same command and dangerouslyDisableSandbox: true. The user will be asked to approve running it without the sandbox.",
  ].join("\n");
}
