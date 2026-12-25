import type {
  AppSettings,
  PersistedWorkspaceSessionEntry,
  RemoteTarget,
  RemoteTargetSnapshot,
  RemoteWorkspaceSessionEntry,
  SSHConnectOptions,
} from "@orvlet/shared";
import { stripSshHostKeyErrorMarker } from "@orvlet/shared";
import type { WindowTabState } from "@/store/tabStore.js";
import { isWorkspaceTab } from "@/store/tabStore.js";
import {
  buildRemoteWorkspaceIdentity,
  buildWorkspaceSessionKey,
  resolveRemoteWorkspaceSessionIdentity,
} from "./remoteWorkspaceHistoryIdentity.js";

export {
  buildRemoteWorkspaceIdentity,
  buildWorkspaceSessionKey,
  formatRemoteWorkspaceDisplayLabel,
  formatRemoteWorkspaceHeaderHostLabel,
  formatRemoteWorkspaceTargetSubtitle,
  resolveRemoteWorkspaceSessionIdentity,
} from "./remoteWorkspaceHistoryIdentity.js";

const REMOTE_WORKSPACE_SESSION_LIMIT = 20;

interface RemoteWorkspaceSessionMutation {
  entry: RemoteWorkspaceSessionEntry;
  nextRemoteSessions: RemoteWorkspaceSessionEntry[];
  credentialsToSave: {
    key: string;
    value: string;
  }[];
  credentialKeysToDelete: string[];
}

interface RemoveRemoteWorkspaceSessionEntriesResult {
  nextRemoteSessions: RemoteWorkspaceSessionEntry[];
  credentialKeysToDelete: string[];
}

function buildRemoteWorkspacePasswordCredentialKey(workspaceKey: string): string {
  return `remote-workspace:${workspaceKey}:password`;
}

function buildRemoteWorkspacePrivateKeyPassphraseCredentialKey(workspaceKey: string): string {
  return `remote-workspace:${workspaceKey}:private-key-passphrase`;
}

function collectRemoteWorkspaceCredentialKeys(snapshot: RemoteTargetSnapshot): string[] {
  if (snapshot.kind === "ssh") {
    return [snapshot.passwordCredentialKey, snapshot.privateKeyPassphraseCredentialKey].filter(
      (key): key is string => typeof key === "string" && key.length > 0,
    );
  }
  if (snapshot.kind === "devcontainer" && snapshot.sshTarget) {
    return collectRemoteWorkspaceCredentialKeys(snapshot.sshTarget);
  }

  return [];
}

function getSshTarget(target: RemoteTarget): SSHConnectOptions | undefined;
function getSshTarget(
  target: RemoteTargetSnapshot,
): Extract<RemoteTargetSnapshot, { kind: "ssh" }> | undefined;
function getSshTarget(target: RemoteTarget | RemoteTargetSnapshot) {
  if (target.kind === "ssh") return target;
  return target.kind === "devcontainer" ? target.sshTarget : undefined;
}

export function hasRemoteWorkspaceIdentity(entry: {
  remoteSessionId?: string;
  remoteTarget?: RemoteTarget;
  workspaceIdentity?: string;
}): boolean {
  return Boolean(entry.remoteSessionId || entry.remoteTarget || entry.workspaceIdentity);
}

function normalizeOptionalPath(path: string | undefined): string | undefined {
  const trimmed = path?.trim();
  return trimmed ? trimmed : undefined;
}

function findMatchingRemoteWorkspaceSessionEntry(
  sessions: RemoteWorkspaceSessionEntry[],
  workspacePath: string,
  target: RemoteTarget | RemoteTargetSnapshot,
): RemoteWorkspaceSessionEntry | null {
  const workspaceIdentity = buildRemoteWorkspaceIdentity(workspacePath, target);
  return (
    sessions.find((entry) => resolveRemoteWorkspaceSessionIdentity(entry) === workspaceIdentity) ??
    null
  );
}

function createRemoteTargetSnapshot(
  workspaceKey: string,
  target: RemoteTarget,
  previousSnapshot?: RemoteTargetSnapshot,
): RemoteTargetSnapshot {
  switch (target.kind) {
    case "ssh":
      return {
        kind: "ssh",
        host: target.host,
        port: target.port,
        username: target.username,
        ...(target.sshConfigAlias?.trim() ? { sshConfigAlias: target.sshConfigAlias.trim() } : {}),
        privateKeyPath: target.privateKeyPath,
        ...(target.jumpHosts && target.jumpHosts.length > 0
          ? { jumpHosts: target.jumpHosts.map((hop) => ({ ...hop })) }
          : {}),
        ...(target.worktreeFolder ? { worktreeFolder: target.worktreeFolder } : {}),
        passwordCredentialKey:
          target.password && target.password.length > 0
            ? previousSnapshot?.kind === "ssh" && previousSnapshot.passwordCredentialKey
              ? previousSnapshot.passwordCredentialKey
              : buildRemoteWorkspacePasswordCredentialKey(workspaceKey)
            : undefined,
        privateKeyPassphraseCredentialKey:
          target.privateKeyPassphrase && target.privateKeyPassphrase.length > 0
            ? previousSnapshot?.kind === "ssh" && previousSnapshot.privateKeyPassphraseCredentialKey
              ? previousSnapshot.privateKeyPassphraseCredentialKey
              : buildRemoteWorkspacePrivateKeyPassphraseCredentialKey(workspaceKey)
            : undefined,
      };
    case "wsl": {
      const user = target.user?.trim();
      return {
        kind: "wsl",
        distro: target.distro,
        ...(user ? { user } : {}),
      };
    }
    case "docker":
      return {
        kind: "docker",
        container: target.container,
      };
    case "devcontainer": {
      const previousSshTarget =
        previousSnapshot?.kind === "devcontainer" ? previousSnapshot.sshTarget : undefined;
      const sshTarget = target.sshTarget
        ? createRemoteTargetSnapshot(workspaceKey, target.sshTarget, previousSshTarget)
        : undefined;
      return {
        kind: "devcontainer",
        workspaceFolder: target.workspaceFolder,
        ...(sshTarget?.kind === "ssh" ? { sshTarget } : {}),
      };
    }
  }
}

export function createRemoteTargetFromSnapshot(
  snapshot: Extract<RemoteTargetSnapshot, { kind: "ssh" }>,
  credentials: { password: string | null; privateKeyPassphrase: string | null },
): Extract<RemoteTarget, { kind: "ssh" }>;
export function createRemoteTargetFromSnapshot(
  snapshot: Extract<RemoteTargetSnapshot, { kind: "wsl" }>,
  credentials: { password: string | null; privateKeyPassphrase: string | null },
): Extract<RemoteTarget, { kind: "wsl" }>;
export function createRemoteTargetFromSnapshot(
  snapshot: Extract<RemoteTargetSnapshot, { kind: "docker" }>,
  credentials: { password: string | null; privateKeyPassphrase: string | null },
): Extract<RemoteTarget, { kind: "docker" }>;
export function createRemoteTargetFromSnapshot(
  snapshot: Extract<RemoteTargetSnapshot, { kind: "devcontainer" }>,
  credentials: { password: string | null; privateKeyPassphrase: string | null },
): Extract<RemoteTarget, { kind: "devcontainer" }>;
export function createRemoteTargetFromSnapshot(
  snapshot: RemoteTargetSnapshot,
  credentials: { password: string | null; privateKeyPassphrase: string | null },
): RemoteTarget;
export function createRemoteTargetFromSnapshot(
  snapshot: RemoteTargetSnapshot,
  credentials: {
    password: string | null;
    privateKeyPassphrase: string | null;
  },
): RemoteTarget {
  switch (snapshot.kind) {
    case "ssh":
      return {
        kind: "ssh",
        host: snapshot.host,
        port: snapshot.port,
        username: snapshot.username,
        ...(snapshot.sshConfigAlias ? { sshConfigAlias: snapshot.sshConfigAlias } : {}),
        ...(snapshot.privateKeyPath ? { privateKeyPath: snapshot.privateKeyPath } : {}),
        ...(snapshot.jumpHosts && snapshot.jumpHosts.length > 0
          ? { jumpHosts: snapshot.jumpHosts.map((hop) => ({ ...hop })) }
          : {}),
        ...(snapshot.worktreeFolder ? { worktreeFolder: snapshot.worktreeFolder } : {}),
        ...(credentials.password ? { password: credentials.password } : {}),
        ...(credentials.privateKeyPassphrase
          ? { privateKeyPassphrase: credentials.privateKeyPassphrase }
          : {}),
      };
    case "wsl":
      return {
        kind: "wsl",
        distro: snapshot.distro,
        ...(snapshot.user ? { user: snapshot.user } : {}),
      };
    case "docker":
      return {
        kind: "docker",
        container: snapshot.container,
      };
    case "devcontainer":
      return {
        kind: "devcontainer",
        workspaceFolder: snapshot.workspaceFolder,
        ...(snapshot.sshTarget
          ? {
              sshTarget: createRemoteTargetFromSnapshot(snapshot.sshTarget, credentials),
            }
          : {}),
      };
  }
}

function upsertRemoteWorkspaceSessionEntries(
  sessions: RemoteWorkspaceSessionEntry[],
  nextEntry: RemoteWorkspaceSessionEntry,
): RemoteWorkspaceSessionEntry[] {
  const nextWorkspaceKey = buildWorkspaceSessionKey(nextEntry);
  return [
    nextEntry,
    ...sessions.filter((entry) => buildWorkspaceSessionKey(entry) !== nextWorkspaceKey),
  ]
    .sort((left, right) => right.lastOpenedAt - left.lastOpenedAt)
    .slice(0, REMOTE_WORKSPACE_SESSION_LIMIT);
}

export function removeRemoteWorkspaceSessionEntries(
  sessions: readonly RemoteWorkspaceSessionEntry[],
  workspaceKeys: readonly string[],
): RemoveRemoteWorkspaceSessionEntriesResult {
  const workspaceKeySet = new Set(
    workspaceKeys.map((workspaceKey) => workspaceKey.trim()).filter(Boolean),
  );
  const credentialKeysToDelete = new Set<string>();
  const nextRemoteSessions: RemoteWorkspaceSessionEntry[] = [];

  for (const session of sessions) {
    const sessionWorkspaceKey = buildWorkspaceSessionKey(session);
    if (!workspaceKeySet.has(sessionWorkspaceKey)) {
      nextRemoteSessions.push(session);
      continue;
    }

    for (const credentialKey of collectRemoteWorkspaceCredentialKeys(session.target)) {
      credentialKeysToDelete.add(credentialKey);
    }
  }

  return {
    nextRemoteSessions,
    credentialKeysToDelete: [...credentialKeysToDelete],
  };
}

export function buildRemoteWorkspaceSessionMutation(params: {
  remoteSessions: RemoteWorkspaceSessionEntry[];
  workspacePath: string;
  localWorkspacePath?: string;
  workspaceIdentity?: string;
  target: RemoteTarget;
  lastConnectionStatus: RemoteWorkspaceSessionEntry["lastConnectionStatus"];
  lastConnectionError?: string;
  touchOpenedAt: boolean;
}): RemoteWorkspaceSessionMutation {
  const currentEntry =
    findMatchingRemoteWorkspaceSessionEntry(
      params.remoteSessions,
      params.workspacePath,
      params.target,
    ) ?? null;
  const resolvedWorkspaceIdentity =
    params.workspaceIdentity ??
    currentEntry?.workspaceIdentity ??
    buildRemoteWorkspaceIdentity(params.workspacePath, params.target);
  const workspaceKey = resolvedWorkspaceIdentity?.trim() || params.workspacePath;
  const nextSnapshot =
    params.lastConnectionStatus === "failed" && currentEntry
      ? currentEntry.target
      : createRemoteTargetSnapshot(workspaceKey, params.target, currentEntry?.target);
  const localWorkspacePath = normalizeOptionalPath(
    params.localWorkspacePath ?? currentEntry?.localWorkspacePath,
  );
  const nextEntry: RemoteWorkspaceSessionEntry = {
    kind: "remote",
    workspacePath: params.workspacePath,
    // filesystem MCP Sync needs to be used by the “Motor” workspace -> The Distance workspace”The shooting.
    // Remote history is only saved by remote routes before it is connected Settings/Header The entrance can no longer restore the standard route.
    ...(localWorkspacePath ? { localWorkspacePath } : {}),
    workspaceIdentity: resolvedWorkspaceIdentity,
    target: nextSnapshot,
    lastOpenedAt: params.touchOpenedAt ? Date.now() : (currentEntry?.lastOpenedAt ?? Date.now()),
    lastConnectionStatus: params.lastConnectionStatus,
    lastConnectionError:
      params.lastConnectionStatus === "failed"
        ? stripSshHostKeyErrorMarker(params.lastConnectionError ?? currentEntry?.lastConnectionError ?? "") || undefined
        : undefined,
  };
  const nextRemoteSessions = upsertRemoteWorkspaceSessionEntries(params.remoteSessions, nextEntry);
  const nextRemoteWorkspaceKeys = new Set(
    nextRemoteSessions.map((entry) => buildWorkspaceSessionKey(entry)),
  );
  const credentialKeysToDelete = new Set<string>();
  const previousCredentialKeys = new Set(
    currentEntry ? collectRemoteWorkspaceCredentialKeys(currentEntry.target) : [],
  );
  const nextCredentialKeys = new Set(collectRemoteWorkspaceCredentialKeys(nextSnapshot));

  for (const previousCredentialKey of previousCredentialKeys) {
    if (!nextCredentialKeys.has(previousCredentialKey)) {
      credentialKeysToDelete.add(previousCredentialKey);
    }
  }

  for (const removedEntry of params.remoteSessions) {
    if (nextRemoteWorkspaceKeys.has(buildWorkspaceSessionKey(removedEntry))) {
      continue;
    }

    for (const credentialKey of collectRemoteWorkspaceCredentialKeys(removedEntry.target)) {
      credentialKeysToDelete.add(credentialKey);
    }
  }

  const credentialsToSave: { key: string; value: string }[] = [];

  const targetSsh = getSshTarget(params.target);
  const snapshotSsh = getSshTarget(nextSnapshot);
  if (targetSsh?.password && snapshotSsh?.passwordCredentialKey) {
    credentialsToSave.push({
      key: snapshotSsh.passwordCredentialKey,
      value: targetSsh.password,
    });
  }

  if (targetSsh?.privateKeyPassphrase && snapshotSsh?.privateKeyPassphraseCredentialKey) {
    credentialsToSave.push({
      key: snapshotSsh.privateKeyPassphraseCredentialKey,
      value: targetSsh.privateKeyPassphrase,
    });
  }

  return {
    entry: nextEntry,
    nextRemoteSessions,
    credentialsToSave,
    credentialKeysToDelete: [...credentialKeysToDelete],
  };
}

export function buildPersistedWorkspaceSessionEntries(
  tabs: WindowTabState[],
  remoteSessionsByWorkspaceKey: ReadonlyMap<string, RemoteWorkspaceSessionEntry>,
): PersistedWorkspaceSessionEntry[] {
  return tabs.reduce<PersistedWorkspaceSessionEntry[]>((entries, tab) => {
    if (!isWorkspaceTab(tab)) {
      return entries;
    }

    if (hasRemoteWorkspaceIdentity(tab)) {
      const workspaceKey = buildWorkspaceSessionKey(tab);
      const remoteEntry = remoteSessionsByWorkspaceKey.get(workspaceKey);

      // lastWorkspaceSession Now is the distance workspace The only source of the persistence.
      // If here because tab Closed and put remote If the item is missing, the next start will directly lose the ”manual re-connect” entrance.
      // As long as the present tab With a remote identity, you need to write the full remote The article.
      if (!remoteEntry) {
        return entries;
      }

      entries.push(remoteEntry);
      return entries;
    }

    entries.push({
      kind: "local",
      workspacePath: tab.workspacePath,
      ...(tab.workspacePurpose ? { workspacePurpose: tab.workspacePurpose } : {}),
    });
    return entries;
  }, []);
}

export function readPersistedWorkspaceSessionEntries(
  settings: Pick<AppSettings, "lastWorkspaceSession">,
): PersistedWorkspaceSessionEntry[] {
  return settings.lastWorkspaceSession ?? [];
}

export function getRemoteWorkspaceSessionEntries(
  settings: Pick<AppSettings, "lastWorkspaceSession">,
): RemoteWorkspaceSessionEntry[] {
  return (settings.lastWorkspaceSession ?? []).flatMap((entry) =>
    entry.kind === "remote" ? [entry] : [],
  );
}

export function buildRemoteWorkspaceSessionEntryMap(
  entries: readonly RemoteWorkspaceSessionEntry[],
): Map<string, RemoteWorkspaceSessionEntry> {
  return new Map(entries.map((entry) => [buildWorkspaceSessionKey(entry), entry] as const));
}
