import type { Dispatch, SetStateAction } from "react";
import type { IPlatformService, RemoteWorkspaceSessionEntry } from "@orvlet/shared";
import { stripRemoteTargetSecrets, stripSshHostKeyErrorMarker } from "@orvlet/shared";
import type { IServiceAccessor } from "@orvlet/services";
import { toast } from "@/components/ui/toast.js";
import {
  buildRemoteWorkspaceSessionMutation,
  buildRemoteWorkspaceIdentity,
  createRemoteTargetFromSnapshot,
  resolveRemoteWorkspaceSessionIdentity,
} from "@/lib/remoteWorkspaceHistory.js";
import { logger } from "@/logger.js";
import {
  bindRemoteWorkspaceIdentity,
  bindRemoteWorkspacePath,
} from "@/store/remoteWorkspaceSessionStore.js";
import { refreshRemotePinnedTasksForSession } from "@/store/remotePinnedTaskStore.js";
import { refreshRemoteTimelineTasksForSession } from "@/store/remoteTimelineTaskStore.js";
import { isWorkspaceTab, type WindowTabState } from "@/store/tabStore.js";

/** the UI finally determined canonical workspacePath/workspaceIdentity connected to the main/host logical session. */
export type BindRemoteWorkspaceSessionContextFn = (params: {
  sessionId: string;
  workspacePath: string;
  workspaceIdentity: string;
}) => Promise<void>;

/**
 * The readable reason a reconnect refused to open another identity: the saved folder now resolves to
 * a different folder on the same host (specs/ssh-remote-workspaces.md, "Restart and reconnect").
 */
export function describeRemoteWorkspaceIdentityChange(
  savedWorkspacePath: string,
  canonicalWorkspacePath: string,
): string {
  return `${savedWorkspacePath} now resolves to ${canonicalWorkspacePath} on this host. Orvlet did not reconnect, because that is a different workspace. Open ${canonicalWorkspacePath} with Remote connection to use it.`;
}

/**
 * Whether a workspace tab with exactly this identity (`workspaceIdentity?.trim() || workspacePath`)
 * is still open. A tab of another identity with the same path (a local folder, another host or
 * container) never counts, so it cannot keep a closed remote workspace alive.
 */
export function isRemoteWorkspaceTabOpen(
  tabs: readonly WindowTabState[],
  workspace: Pick<RemoteWorkspaceSessionEntry, "workspacePath" | "workspaceIdentity">,
): boolean {
  const workspaceKey = workspace.workspaceIdentity?.trim() || workspace.workspacePath;
  return tabs.some(
    (tab) =>
      isWorkspaceTab(tab) && (tab.workspaceIdentity?.trim() || tab.workspacePath) === workspaceKey,
  );
}

type ManualReconnectRemoteWorkspaceParams = {
  sessionEntry: RemoteWorkspaceSessionEntry;
  activateTabByPath: (workspacePath: string, options?: { workspaceIdentity?: string }) => boolean;
  setReconnectingRemoteWorkspaceKeys: Dispatch<SetStateAction<string[]>>;
  loadCredential: IServiceAccessor["credentialService"]["load"];
  connectRemoteWorkspaceTarget: (
    target: Parameters<IPlatformService["connectRemote"]>[0],
    requestId?: string,
    context?: Parameters<IPlatformService["connectRemote"]>[2],
    connectOptions?: { unattended?: boolean },
  ) => Promise<string>;
  resolveRemoteWorkspaceCanonicalPath: (
    sessionId: string,
    workspacePath: string,
  ) => Promise<string>;
  disposeRemoteWorkspaceSession: (sessionId: string) => Promise<void>;
  bindRemoteWorkspacePath: typeof bindRemoteWorkspacePath;
  bindRemoteWorkspaceIdentity: typeof bindRemoteWorkspaceIdentity;
  upsertWorkspaceTab: (
    workspacePath: string,
    options?: {
      remoteSessionId?: string;
      remoteTarget?: Parameters<IPlatformService["connectRemote"]>[0];
      workspaceIdentity?: string;
      localWorkspacePath?: string;
    },
  ) => void;
  commitRemoteWorkspaceSessionMutation: (
    mutation: ReturnType<typeof buildRemoteWorkspaceSessionMutation>,
  ) => Promise<RemoteWorkspaceSessionEntry>;
  getRemoteSessions: () => RemoteWorkspaceSessionEntry[];
  logger: Pick<typeof logger, "warn">;
  toast: typeof toast;
  shouldKeepReconnectedWorkspace?: (
    context: Pick<RemoteWorkspaceSessionEntry, "workspacePath" | "workspaceIdentity">,
  ) => boolean;
  onWorkspaceActivated?: (target: { workspacePath: string; workspaceIdentity: string }) => void;
  options?: ReconnectRemoteWorkspaceOptions;
};

export interface SshReconnectCredentials {
  password: string | null;
  privateKeyPassphrase: string | null;
}

export interface ReconnectRemoteWorkspaceOptions {
  activateWorkspaceAfterReconnect?: boolean;
  showErrorToast?: boolean;
  requestId?: string;
  throwOnFailure?: boolean;
  /**
   * An automatic rejoin (specs/ssh-remote-workspaces.md): an unknown host key is declined without a
   * prompt, so nothing appears on its own.
   */
  unattended?: boolean;
  /** After the shared Host is ready, sibling recycled initiators are prohibited from reading their historical evidence again. */
  sshCredentialsOverride?: SshReconnectCredentials;
  /** The logical connect returned and the shared SSH Host is ready; workspace initialization may continue or fail. */
  onSshHostReady?: (credentials: SshReconnectCredentials) => void;
}

export async function reconnectRemoteWorkspaceHistoryEntry({
  sessionEntry,
  activateTabByPath,
  setReconnectingRemoteWorkspaceKeys,
  loadCredential,
  connectRemoteWorkspaceTarget,
  resolveRemoteWorkspaceCanonicalPath,
  disposeRemoteWorkspaceSession,
  bindRemoteWorkspacePath,
  bindRemoteWorkspaceIdentity,
  upsertWorkspaceTab,
  commitRemoteWorkspaceSessionMutation,
  getRemoteSessions,
  logger,
  toast,
  shouldKeepReconnectedWorkspace,
  onWorkspaceActivated,
  options,
}: ManualReconnectRemoteWorkspaceParams): Promise<void> {
  const activateWorkspaceAfterReconnect = options?.activateWorkspaceAfterReconnect ?? true;
  const showErrorToast = options?.showErrorToast ?? true;
  const fallbackWorkspaceIdentity = resolveRemoteWorkspaceSessionIdentity(sessionEntry);
  const reconnectWorkspaceKey = fallbackWorkspaceIdentity?.trim() || sessionEntry.workspacePath;

  setReconnectingRemoteWorkspaceKeys((currentKeys) =>
    currentKeys.includes(reconnectWorkspaceKey)
      ? currentKeys
      : [...currentKeys, reconnectWorkspaceKey],
  );

  let reconnectTarget = createRemoteTargetFromSnapshot(sessionEntry.target, {
    password: null,
    privateKeyPassphrase: null,
  });
  // A reconnect keeps the saved path and identity; it never switches the tab to another identity.
  const resolvedWorkspacePath = sessionEntry.workspacePath;
  const resolvedWorkspaceIdentity = fallbackWorkspaceIdentity;
  try {
    const sshSnapshot =
      sessionEntry.target.kind === "ssh"
        ? sessionEntry.target
        : sessionEntry.target.kind === "devcontainer"
          ? sessionEntry.target.sshTarget
          : undefined;
    const sshCredentials = options?.sshCredentialsOverride ?? {
      password:
        sshSnapshot?.passwordCredentialKey
          ? await loadCredential(sshSnapshot.passwordCredentialKey)
          : null,
      privateKeyPassphrase:
        sshSnapshot?.privateKeyPassphraseCredentialKey
          ? await loadCredential(sshSnapshot.privateKeyPassphraseCredentialKey)
          : null,
    };
    reconnectTarget = createRemoteTargetFromSnapshot(sessionEntry.target, sshCredentials);
    const sessionId = await connectRemoteWorkspaceTarget(reconnectTarget, options?.requestId, {
      workspacePath: sessionEntry.workspacePath,
      workspaceIdentity: fallbackWorkspaceIdentity,
      connectTrigger: "reconnect",
    }, options?.unattended ? { unattended: true } : undefined);
    if (reconnectTarget.kind === "ssh") {
      // Host ready and provider/task waiting on workspace initialization must be notified in phase.
      // sibling: from now on it can be reused once the initiator credential creates the attachment; there is no need to wait for or read the certificate again.
      options?.onSshHostReady?.(sshCredentials);
    }
    const canonicalWorkspacePath = await resolveRemoteWorkspaceCanonicalPath(
      sessionId,
      sessionEntry.workspacePath,
    );
    const canonicalWorkspaceIdentity = buildRemoteWorkspaceIdentity(
      canonicalWorkspacePath,
      reconnectTarget,
    );
    if (canonicalWorkspaceIdentity !== fallbackWorkspaceIdentity) {
      // A reconnect restores exactly the saved identity (specs/ssh-remote-workspaces.md, "Restart and
      // reconnect"). A folder that now resolves elsewhere is a different workspace: close the new
      // session and keep the saved tab and entry instead of opening a second identity. A failure to
      // close it is logged; the readable reason stays what the entry records and the user sees.
      try {
        await disposeRemoteWorkspaceSession(sessionId);
      } catch (disposeError) {
        logger.warn("[Root] Closing the remote session of a changed workspace identity failed", {
          workspacePath: sessionEntry.workspacePath,
          error: disposeError instanceof Error ? disposeError.message : String(disposeError),
        });
      }
      throw new Error(
        describeRemoteWorkspaceIdentityChange(sessionEntry.workspacePath, canonicalWorkspacePath),
      );
    }
    // Same identity: the tab, the saved entry and the Main/Host logical session descriptor (created by
    // connect from this saved path and identity) stay keyed exactly as saved. A different spelling of
    // the same folder (for example a trailing slash) is not rebound, so it cannot open a second tab.

    // During manual reconnection, the user may first reconnect and then immediately remove the remote tab.
    // If this is not successfully persisted before another reservation test, it will add back the workspace the user just removed.
    if (
      shouldKeepReconnectedWorkspace &&
      !shouldKeepReconnectedWorkspace({
        workspacePath: resolvedWorkspacePath,
        workspaceIdentity: resolvedWorkspaceIdentity,
      })
    ) {
      logger.warn("[Root] remote workspace In the process of re-connection has been removed, jumped over recovery and recycled session", {
        workspacePath: resolvedWorkspacePath,
      });
      await disposeRemoteWorkspaceSession(sessionId);
      return;
    }
    bindRemoteWorkspacePath(resolvedWorkspacePath, sessionId);
    bindRemoteWorkspaceIdentity(resolvedWorkspaceIdentity, sessionId);
    upsertWorkspaceTab(resolvedWorkspacePath, {
      remoteSessionId: sessionId,
      remoteTarget: stripRemoteTargetSecrets(reconnectTarget),
      workspaceIdentity: resolvedWorkspaceIdentity,
      localWorkspacePath: sessionEntry.localWorkspacePath,
    });
    if (activateWorkspaceAfterReconnect) {
      // The side bar will first activate the disconnected tab that has only identity and no remoteSessionId yet,
      // Because the conversation provider returns null while waiting for the remote, the right side goes completely black during the connection.
      // must be linked first services and silently backfill tab of session Metadata, again activated tab with the draft.
      const activated = activateTabByPath(resolvedWorkspacePath, {
        workspaceIdentity: resolvedWorkspaceIdentity,
      });
      if (activated) {
        onWorkspaceActivated?.({
          workspacePath: resolvedWorkspacePath,
          workspaceIdentity: resolvedWorkspaceIdentity,
        });
      }
    }
    await commitRemoteWorkspaceSessionMutation(
      buildRemoteWorkspaceSessionMutation({
        remoteSessions: getRemoteSessions(),
        workspacePath: resolvedWorkspacePath,
        localWorkspacePath: sessionEntry.localWorkspacePath,
        workspaceIdentity: resolvedWorkspaceIdentity,
        target: reconnectTarget,
        lastConnectionStatus: "connected",
        touchOpenedAt: true,
      }),
    );
    await Promise.all([
      refreshRemotePinnedTasksForSession({
        sessionId,
        workspacePath: resolvedWorkspacePath,
        workspaceIdentity: resolvedWorkspaceIdentity,
      }),
      refreshRemoteTimelineTasksForSession({
        sessionId,
        workspacePath: resolvedWorkspacePath,
        workspaceIdentity: resolvedWorkspaceIdentity,
      }),
    ]);
  } catch (error) {
    const message = stripSshHostKeyErrorMarker(error instanceof Error ? error.message : String(error));
    logger.warn("[Root] Manual remotely workspace failed", {
      workspacePath: resolvedWorkspacePath,
      error: message,
    });
    await commitRemoteWorkspaceSessionMutation(
      buildRemoteWorkspaceSessionMutation({
        remoteSessions: getRemoteSessions(),
        workspacePath: resolvedWorkspacePath,
        workspaceIdentity: resolvedWorkspaceIdentity,
        target: reconnectTarget,
        lastConnectionStatus: "failed",
        lastConnectionError: message,
        touchOpenedAt: false,
      }),
    );
    if (showErrorToast) {
      toast(message);
    }
    if (options?.throwOnFailure) {
      // The desktop end re-connect button needs to sweat the abnormal and pass through toast/The state of the backdrop,
      // The phone end Web Remote control is RPC The failure must be clearly returned to the phone end.
      throw error;
    }
  } finally {
    setReconnectingRemoteWorkspaceKeys((currentKeys) =>
      currentKeys.filter((key) => key !== reconnectWorkspaceKey),
    );
  }
}
