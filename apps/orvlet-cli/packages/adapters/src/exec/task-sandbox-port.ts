// A task's permission profile (specs/permission-profiles.md): every command sandbox question the
// runtime asks through its execution port is answered with the task's snapshot policy. Wrapping the
// port keeps one path for the Bash tool, terminals, formatters, the debugger, Git reads, the
// privacy-egress check and the permission check, without per-call-site code.

import type { ExecutionPort } from "@orvlet/contracts";
import type { CommandSandboxPolicy, CommandSandboxScope } from "@orvlet/shared/command-sandbox";

export function withTaskCommandSandboxPolicy(
  port: ExecutionPort,
  taskPolicy: CommandSandboxPolicy | undefined,
): ExecutionPort {
  if (!taskPolicy || !port.resolveCommandSandbox) return port;
  const resolve = port.resolveCommandSandbox.bind(port);
  return new Proxy(port, {
    get(target, property) {
      if (property === "resolveCommandSandbox") {
        return (scope: CommandSandboxScope) => resolve({ ...scope, taskPolicy });
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}
