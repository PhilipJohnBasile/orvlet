// launch/attach arguments per adapter kind (specs/debugging.md "Adapters").

import type { DapAdapterSpec } from "./adapters.js";

export interface LaunchInput {
  program: string;
  args: readonly string[];
  cwd: string;
  stopOnEntry: boolean;
}

export function launchArguments(adapter: DapAdapterSpec, input: LaunchInput): Record<string, unknown> {
  return {
    ...adapter.launchDefaults,
    name: `Orvlet: ${adapter.name}`,
    request: "launch",
    program: input.program,
    args: [...input.args],
    cwd: input.cwd,
    stopOnEntry: input.stopOnEntry,
  };
}

export type AttachTarget = { pid: number } | { host: string; port: number };

/**
 * `direct`: connect the DAP client to host:port itself (a `dlv dap --listen` server) instead of
 * spawning an adapter.
 */
export function attachPlan(
  adapter: DapAdapterSpec,
  target: AttachTarget,
  cwd: string,
): { direct: boolean; args: Record<string, unknown> } {
  const base = { ...adapter.attachDefaults, name: `Orvlet: ${adapter.name}`, request: "attach", cwd };
  if ("pid" in target) {
    switch (adapter.kind) {
      case "debugpy":
      case "js-debug":
        return { direct: false, args: { ...base, processId: adapter.kind === "js-debug" ? String(target.pid) : target.pid } };
      case "lldb":
        return { direct: false, args: { ...base, pid: target.pid } };
      case "dlv":
        return { direct: false, args: { ...base, mode: "local", processId: target.pid } };
      default:
        return { direct: false, args: { ...base, pid: target.pid, processId: target.pid } };
    }
  }
  switch (adapter.kind) {
    case "debugpy":
      return { direct: false, args: { ...base, connect: { host: target.host, port: target.port } } };
    case "lldb":
      return { direct: false, args: { ...base, "gdb-remote-hostname": target.host, "gdb-remote-port": target.port } };
    case "js-debug":
      return { direct: false, args: { ...base, address: target.host, port: target.port } };
    case "dlv":
      return { direct: true, args: { ...base, mode: "remote" } };
    default:
      return { direct: false, args: { ...base, host: target.host, port: target.port } };
  }
}

/** Replaces `${port}` in adapter arguments. */
export function substitutePort(args: readonly string[], port: number): string[] {
  return args.map((arg) => arg.split("${port}").join(String(port)));
}
