// The subagent depth, runaway caps and delegation mode a task starts with (specs/subagent-delegation-controls.md).
import type { AgentRuntimeConfig } from "@orvlet/core";

type SubagentFileSettings = {
  maxDepth?: number;
  maxConcurrent?: number;
  maxSpawns?: number;
  maxWebSearches?: number;
  delegation?: "off" | "on_request" | "proactive";
  effort?: string;
};

/**
 * The host's `subagents` runtime config with the depth, caps and delegation mode a task starts with
 * (specs/subagent-delegation-controls.md): the host's value wins over the user's config file.
 */
export function subagentControlsFromConfig(
  file: SubagentFileSettings | undefined,
  host: NonNullable<AgentRuntimeConfig["subagents"]> | undefined,
): NonNullable<AgentRuntimeConfig["subagents"]> {
  const maxDepth = host?.maxDepth ?? file?.maxDepth;
  const caps = {
    ...(file?.maxConcurrent !== undefined ? { maxConcurrent: file.maxConcurrent } : {}),
    ...(file?.maxSpawns !== undefined ? { maxSpawns: file.maxSpawns } : {}),
    ...(file?.maxWebSearches !== undefined ? { maxWebSearches: file.maxWebSearches } : {}),
    ...host?.caps,
  };
  const delegation = host?.delegation ?? file?.delegation;
  const effort = host?.effort ?? file?.effort;
  return {
    ...host,
    ...(maxDepth !== undefined ? { maxDepth } : {}),
    ...(Object.keys(caps).length > 0 ? { caps } : {}),
    ...(delegation ? { delegation } : {}),
    ...(effort ? { effort } : {}),
  };
}
