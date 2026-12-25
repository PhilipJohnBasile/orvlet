import type { OrvletSessionStateSnapshot } from "@orvlet/shared";
import type {
  OrvletSessionWorkspaceTarget,
  OrvletTaskTarget,
} from "#src/orvlet-session/orvletSession.js";

function getWorkspaceKey(target: OrvletSessionWorkspaceTarget): string {
  return target.workspaceIdentity?.trim() || target.workspacePath;
}

function getSessionScopedKey(target: OrvletTaskTarget): string {
  return `${getWorkspaceKey(target)}\0${target.sessionId}`;
}

export function createOrvletDeferredDraftRegistry() {
  const sessionKeys = new Set<string>();

  return {
    remember(params: OrvletSessionWorkspaceTarget, snapshot: OrvletSessionStateSnapshot): void {
      sessionKeys.add(
        getSessionScopedKey({
          workspacePath: snapshot.session.workspace.workspacePath,
          workspaceIdentity:
            snapshot.session.workspace.workspaceIdentity ?? params.workspaceIdentity,
          sessionId: snapshot.session.sessionId,
        }),
      );
    },

    has(target: OrvletTaskTarget): boolean {
      return sessionKeys.has(getSessionScopedKey(target));
    },

    forget(target: OrvletTaskTarget): void {
      sessionKeys.delete(getSessionScopedKey(target));
    },
  };
}
