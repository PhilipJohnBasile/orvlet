// bubblewrap (bwrap) arguments for the Linux command sandbox (specs/command-sandbox.md).
// tests/bubblewrap-private-state.test.ts runs real bubblewrap when it is installed on Linux.

import type { CommandSandboxNetwork } from "../command-sandbox.js";
import type { CommandSandboxPathPlan } from "./sandbox-paths.js";

export function buildBubblewrapArgs(input: {
  network: CommandSandboxNetwork;
  paths: CommandSandboxPathPlan;
  /** Mounts over Orvlet's private state (bubblewrap-private-state.ts), after the protected paths. */
  privateStateArgs?: readonly string[];
}): string[] {
  const args = [
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
  ];
  for (const root of input.paths.writableRoots) {
    // --bind-try skips paths that do not exist (for example cache folders never created).
    args.push("--bind-try", root, root);
  }
  for (const path of [...input.paths.protectedSubpaths, ...input.paths.protectedLiterals]) {
    args.push("--ro-bind-try", path, path);
  }
  args.push(...(input.privateStateArgs ?? []));
  // Hidden paths (`orvlet sandbox --hide`): an empty folder or /dev/null is mounted over them.
  for (const path of input.paths.hiddenFolders ?? []) args.push("--tmpfs", path);
  for (const path of input.paths.hiddenFiles ?? []) args.push("--ro-bind", "/dev/null", path);
  // The allowlist proxy is not reachable from a separate network namespace and no bridge is
  // implemented, so on Linux `allowlist` blocks all network access like `off` (fail closed).
  if (input.network === "off" || input.network === "allowlist") args.push("--unshare-net");
  args.push("--die-with-parent", "--new-session", "--");
  return args;
}
