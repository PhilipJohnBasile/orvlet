import type { SessionInfo } from "@orvlet/contracts";
import { parseRemoteWorkspaceIdentity, type OrvletWorkspaceRef } from "@orvlet/shared";

export function buildWorkspaceRef(input: {
  workspaceIdentity?: string;
  workspacePath: string;
}): OrvletWorkspaceRef {
  const workspaceIdentity = input.workspaceIdentity?.trim() || undefined;
  return {
    workspaceIdentity,
    workspaceKey: workspaceIdentity ?? input.workspacePath,
    workspacePath: input.workspacePath,
  };
}

/**
 * Rebuilds a protocol workspace reference from a persisted session row without stripping its
 * canonical workspace identity (`workspaceIdentity?.trim() || workspacePath`).
 */
export function buildPersistedSessionWorkspaceRef(
  session: Pick<SessionInfo, "workspaceID" | "path" | "directory">,
): OrvletWorkspaceRef {
  return buildWorkspaceRef({
    workspaceIdentity: session.workspaceID,
    workspacePath: session.path || session.directory,
  });
}

/**
 * will V4 workspaceId The local route/remote identity The dual-form unification is workspace ref.
 */
export function resolveWorkspaceRefFromId(workspaceId: string): OrvletWorkspaceRef {
  const parsedRemote = parseRemoteWorkspaceIdentity(workspaceId);
  if (!parsedRemote) {
    // illegal remote identity If it continues to be processed on the local route, it will be again identity Writing
    // directory/path. remote The name space must be fail-closed, Local routes remain fallback.
    if (workspaceId.startsWith("remote:")) {
      throw new Error(`Invalid remote workspace identity: ${workspaceId}`);
    }
    return buildWorkspaceRef({ workspacePath: workspaceId });
  }

  // with manifest user of WSL identity The previous analysis will fall into the local route branch after failure,
  // to complete identity being considered workingDirectory. It is unified shared parser Distinguish identity and path.
  return buildWorkspaceRef({
    workspaceIdentity: workspaceId,
    workspacePath: parsedRemote.workspacePath,
  });
}
