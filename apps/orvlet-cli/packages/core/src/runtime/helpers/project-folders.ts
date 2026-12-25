// Multi-folder projects (specs/multi-folder-projects.md): the usable additional folders of this
// session's project, as the execution port resolves them on this machine. Never throws: without
// the port, or when it fails, the project has only its primary folder.

import type { ExecutionPort } from "@orvlet/contracts";

export async function resolveRuntimeProjectFolders(runtime: {
  executionPort?: ExecutionPort;
  workspaceRoot: string;
  config: { workspaceIdentity?: { toString(): string } | string };
}): Promise<string[]> {
  const port = runtime.executionPort;
  if (!port?.resolveProjectFolders || !runtime.workspaceRoot) return [];
  const identity = runtime.config.workspaceIdentity?.toString().trim();
  try {
    const state = await port.resolveProjectFolders({
      workspaceRoot: runtime.workspaceRoot,
      ...(identity ? { workspaceIdentity: identity } : {}),
    });
    return state.folders;
  } catch {
    return [];
  }
}
