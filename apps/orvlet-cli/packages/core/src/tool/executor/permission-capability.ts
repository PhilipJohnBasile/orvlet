import type { ModelToolSideEffectScope } from "@orvlet/contracts";
import type { PermissionToolCapability } from "../../permission/service.js";
import type { ToolEntry, ToolRuntimePermissionCapabilityContext } from "../types.js";
import type { ToolExecutorDeps } from "./types.js";

export function resolveRuntimePermissionCapability(
  entry: ToolEntry,
  input: unknown,
  context: ToolRuntimePermissionCapabilityContext,
): PermissionToolCapability {
  const runtimeCapability = entry.resolvePermissionCapability?.(input, context);
  return {
    ...entry.metadata,
    ...runtimeCapability,
    permission: {
      ...entry.permission,
      ...runtimeCapability?.permission,
    },
  };
}

/**
 * The side-effect flag **after analysis** for a call, attached to `ToolCallStarted`: the same parsing as permissions, so the operationalized conclusions for Bash read-only commands take effect together.
 * Members (the driver of dynamic-workflow) use it in the handler to determine whether this operation will rewrite the workspace before doing so.
 */
export function resolveToolCallCapabilityFlags(
  deps: ToolExecutorDeps,
  entry: ToolEntry,
  input: unknown,
): { readOnly?: boolean; sideEffectScope?: ModelToolSideEffectScope } {
  const capability = resolveRuntimePermissionCapability(
    entry,
    input,
    resolveRuntimePermissionContext(deps),
  );
  return { readOnly: capability.readOnly, sideEffectScope: capability.sideEffectScope };
}

export function resolveRuntimePermissionContext(
  deps: ToolExecutorDeps,
): ToolRuntimePermissionCapabilityContext {
  return {
    runtimeScope: deps.runtimeScope,
    sessionId: String(deps.sessionId),
    workingDirectory: deps.getWorkingDirectory(),
    workspaceRoot: deps.getWorkspaceRoot(),
  };
}

/**
 * Runtime permission context plus the effective command sandbox state for shell tools
 * (specs/command-sandbox.md). The state is read asynchronously here so the synchronous
 * capability resolvers can use it.
 */
export async function resolveRuntimePermissionContextWithSandbox(
  deps: ToolExecutorDeps,
  entry: ToolEntry,
): Promise<ToolRuntimePermissionCapabilityContext> {
  const context = resolveRuntimePermissionContext(deps);
  const port = deps.executionPort;
  if (entry.permission?.permission !== "bash" || !port?.resolveCommandSandbox) return context;
  const commandSandbox = await port.resolveCommandSandbox({
    workspaceRoot: context.workspaceRoot,
    ...(deps.workspaceIdentity ? { workspaceIdentity: deps.workspaceIdentity } : {}),
  });
  return { ...context, commandSandbox };
}
