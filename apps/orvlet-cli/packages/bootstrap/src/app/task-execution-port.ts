// The execution port of a task runtime: scoped to the task's workspace for the shell environment
// policy (specs/shell-environment-policy.md) and answering command sandbox questions with the
// task's permission profile snapshot when it has one (specs/permission-profiles.md). The main
// runtime and its workflow actors build their ports here so both rules have one path.

import {
  createNodeExecutionAdapter,
  withTaskCommandSandboxPolicy,
  type NodeExecutionAdapterOptions,
} from "@orvlet/adapters/exec";
import type { ExecutionPort } from "@orvlet/contracts";
import type { AgentRuntimeConfig } from "@orvlet/core";

export function createTaskExecutionPort(
  options: Omit<NodeExecutionAdapterOptions, "workspaceScope">,
  task: {
    workingDirectory: string;
    runtimeConfig: Pick<AgentRuntimeConfig, "workspaceIdentity" | "permissionProfile"> | undefined;
  },
): ExecutionPort {
  const identity = task.runtimeConfig?.workspaceIdentity?.toString().trim();
  const port = createNodeExecutionAdapter({
    ...options,
    workspaceScope: {
      workspaceRoot: task.workingDirectory,
      ...(identity ? { workspaceIdentity: identity } : {}),
    },
  });
  return withTaskCommandSandboxPolicy(port, task.runtimeConfig?.permissionProfile?.policy);
}

/** Wraps an injected port (tests, hosts) with the task's permission profile. */
export function applyTaskPermissionProfile(
  port: ExecutionPort,
  runtimeConfig: Pick<AgentRuntimeConfig, "permissionProfile"> | undefined,
): ExecutionPort {
  return withTaskCommandSandboxPolicy(port, runtimeConfig?.permissionProfile?.policy);
}
