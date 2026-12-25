// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/remoteShellReconnectIdentity.row816.test.ts
//
// Ledger row 816: supported-host remote shells (SSH, Docker, Dev Container) reconnect after an app
// restart to their exact workspace identity (specs/ssh-remote-workspaces.md, "Restart and
// reconnect"). The production restore, reconnect, persistence, tab store and host-key confirmation
// code runs here; only the connection itself is a recorded stand-in (the real SSH and container
// paths are in tests/remote-shell-restart-reconnect.row816.test.ts).
import assert from "node:assert/strict";
import test from "node:test";
import {
  formatSshHostKeyErrorMessage,
  type AppSettings,
  type RemoteTarget,
  type RemoteWorkspaceSessionEntry,
  type SshHostKeyProblem,
} from "@orvlet/shared";
import {
  buildRemoteWorkspaceIdentity,
  buildRemoteWorkspaceSessionMutation,
  getRemoteWorkspaceSessionEntries,
} from "../src/lib/remoteWorkspaceHistory.js";
import { connectWithHostKeyConfirmation } from "../src/lib/sshHostKeyConfirmation.js";
import { getRemoteWorkspaceTooltipDetails } from "../src/lib/remoteWorkspaceTooltipDetails.js";
import {
  describeRemoteWorkspaceIdentityChange,
  isRemoteWorkspaceTabOpen,
  reconnectRemoteWorkspaceHistoryEntry,
} from "../src/root/reconnectRemoteWorkspaceHistoryEntry.js";
import {
  buildRemoteWorkspacePersistPatch,
  restorePersistedRemoteWorkspaceSessions,
} from "../src/root/remoteWorkspaceSessionPersistence.js";
import { createTabStore, isWorkspaceTab, type WorkspaceTabState } from "../src/store/tabStore.js";

const SHARED_PATH = "/home/me/project";

const sshTargetA = { kind: "ssh", host: "build-a.example", port: 22, username: "me" } as const;
const sshTargetB = { kind: "ssh", host: "build-b.example", port: 2222, username: "me" } as const;
const dockerTarget = { kind: "docker", container: "web" } as const;
const devcontainerTarget = {
  kind: "devcontainer",
  workspaceFolder: "/Users/me/project",
  sshTarget: { kind: "ssh", host: "build-a.example", port: 22, username: "me" },
} as const;

function remoteEntry(
  target: RemoteWorkspaceSessionEntry["target"],
  openedAt: number,
): RemoteWorkspaceSessionEntry {
  return {
    kind: "remote",
    workspacePath: SHARED_PATH,
    workspaceIdentity: buildRemoteWorkspaceIdentity(SHARED_PATH, target),
    target,
    lastOpenedAt: openedAt,
    lastConnectionStatus: "connected",
  };
}

const sshEntryA = remoteEntry(sshTargetA, 1_700_000_000_000);
const sshEntryB = remoteEntry(sshTargetB, 1_700_000_000_001);
const dockerEntry = remoteEntry(dockerTarget, 1_700_000_000_002);
const devcontainerEntry = remoteEntry(devcontainerTarget, 1_700_000_000_003);

/** settings.json as the previous app run left it: a local folder and four remote workspaces, all at the same path. */
function savedSettings(): AppSettings {
  return JSON.parse(
    JSON.stringify({
      lastWorkspaceSession: [
        { kind: "local", workspacePath: SHARED_PATH },
        sshEntryA,
        sshEntryB,
        dockerEntry,
        devcontainerEntry,
      ],
      lastActiveTabIndex: 0,
    }),
  ) as AppSettings;
}

/** A restarted window: restored tabs, the remote history it persists, and a recorded connection stand-in. */
function restartWindow(
  options: { canonicalPath?: (path: string) => string; disposeError?: Error } = {},
) {
  const tabStoreApi = createTabStore(null);
  let settings = savedSettings();
  restorePersistedRemoteWorkspaceSessions({ settings, tabStoreApi });
  let remoteSessions = getRemoteWorkspaceSessionEntries(settings);
  const connects: Array<{ target: RemoteTarget; context: unknown }> = [];
  const disposed: string[] = [];
  const toasts: string[] = [];
  let nextSession = 0;

  async function reconnect(
    entry: RemoteWorkspaceSessionEntry,
    extra: { closeTabWhileConnecting?: boolean } = {},
  ) {
    const sessionEntry = remoteSessions.find(
      (candidate) => candidate.workspaceIdentity === entry.workspaceIdentity,
    );
    assert.ok(sessionEntry, "the saved entry exists after restart");
    await reconnectRemoteWorkspaceHistoryEntry({
      sessionEntry,
      activateTabByPath: (path, activateOptions) =>
        tabStoreApi.getState().activateTabByPath(path, activateOptions),
      setReconnectingRemoteWorkspaceKeys: () => undefined,
      loadCredential: async () => null,
      connectRemoteWorkspaceTarget: async (target, _requestId, context) => {
        connects.push({ target, context });
        if (extra.closeTabWhileConnecting) {
          const tab = tabStoreApi
            .getState()
            .tabs.find(
              (candidate) =>
                isWorkspaceTab(candidate) &&
                candidate.workspaceIdentity === entry.workspaceIdentity,
            );
          if (tab) tabStoreApi.getState().closeTab(tab.id);
        }
        nextSession += 1;
        return `remote-session-${nextSession}`;
      },
      resolveRemoteWorkspaceCanonicalPath: async (_sessionId, path) =>
        options.canonicalPath?.(path) ?? path,
      disposeRemoteWorkspaceSession: async (sessionId) => {
        disposed.push(sessionId);
        if (options.disposeError) throw options.disposeError;
      },
      bindRemoteWorkspacePath: () => undefined,
      bindRemoteWorkspaceIdentity: () => undefined,
      upsertWorkspaceTab: (path, upsertOptions) => {
        tabStoreApi.getState().ensureWorkspaceTab(path, upsertOptions);
      },
      commitRemoteWorkspaceSessionMutation: async (mutation) => {
        remoteSessions = mutation.nextRemoteSessions;
        settings = {
          ...settings,
          ...buildRemoteWorkspacePersistPatch(tabStoreApi.getState(), remoteSessions),
        };
        return mutation.entry;
      },
      getRemoteSessions: () => remoteSessions,
      logger: { warn: () => undefined },
      toast: ((message: string) => {
        toasts.push(message);
      }) as never,
      shouldKeepReconnectedWorkspace: (workspace) =>
        isRemoteWorkspaceTabOpen(tabStoreApi.getState().tabs, workspace),
      options: { activateWorkspaceAfterReconnect: true, showErrorToast: true },
    });
  }

  return {
    tabStoreApi,
    connects,
    disposed,
    toasts,
    reconnect,
    workspaceTabs: () => tabStoreApi.getState().tabs.filter(isWorkspaceTab),
    tabFor: (entry: RemoteWorkspaceSessionEntry): WorkspaceTabState | undefined =>
      tabStoreApi
        .getState()
        .tabs.filter(isWorkspaceTab)
        .find((tab) => tab.workspaceIdentity === entry.workspaceIdentity),
    savedEntry: (entry: RemoteWorkspaceSessionEntry) =>
      (settings.lastWorkspaceSession ?? []).find(
        (candidate) =>
          candidate.kind === "remote" && candidate.workspaceIdentity === entry.workspaceIdentity,
      ) as RemoteWorkspaceSessionEntry | undefined,
    settings: () => settings,
  };
}

test("restart restores every workspace with the same path as its own disconnected tab and connects nothing", () => {
  const window = restartWindow();
  const tabs = window.workspaceTabs();
  assert.equal(tabs.length, 5, "one local and four remote workspaces, none merged by path");
  assert.ok(tabs.every((tab) => tab.workspacePath === SHARED_PATH));
  assert.equal(
    new Set(tabs.map((tab) => tab.workspaceIdentity?.trim() || tab.workspacePath)).size,
    5,
  );
  assert.ok(
    tabs.every((tab) => tab.remoteSessionId === undefined),
    "no tab is connected after restart",
  );
  assert.equal(window.connects.length, 0, "a restart opens no connection by itself");
});

for (const [label, entry] of [
  ["SSH", sshEntryA],
  ["Docker container", dockerEntry],
  ["Dev Container on an SSH host", devcontainerEntry],
] as const) {
  test(`a ${label} shell reconnects after restart to exactly its saved identity`, async () => {
    const window = restartWindow();
    const restoredTab = window.tabFor(entry);
    assert.ok(restoredTab);

    await window.reconnect(entry);

    assert.equal(window.connects.length, 1);
    assert.deepEqual(window.connects[0]?.context, {
      workspacePath: SHARED_PATH,
      workspaceIdentity: entry.workspaceIdentity,
      connectTrigger: "reconnect",
    });
    assert.equal(window.connects[0]?.target.kind, entry.target.kind);
    const reconnectedTab = window.tabFor(entry);
    assert.equal(reconnectedTab?.id, restoredTab.id, "the restored tab itself is reconnected");
    assert.equal(reconnectedTab?.remoteSessionId, "remote-session-1");
    assert.equal(reconnectedTab?.workspaceIdentity, entry.workspaceIdentity);
    assert.equal(window.workspaceTabs().length, 5, "no second tab appears");
    // The other workspaces with the same path stay exactly as restored.
    for (const tab of window.workspaceTabs()) {
      if (tab.id !== restoredTab.id)
        assert.equal(tab.remoteSessionId, undefined, tab.workspaceIdentity ?? tab.workspacePath);
    }
    const saved = window.savedEntry(entry);
    assert.equal(saved?.lastConnectionStatus, "connected");
    assert.equal(saved?.workspaceIdentity, entry.workspaceIdentity);
    assert.equal(
      (window.settings().lastWorkspaceSession ?? []).filter(
        (candidate) => candidate.kind === "remote",
      ).length,
      4,
      "the reconnect adds no remote entry",
    );
    assert.deepEqual(window.disposed, []);
  });
}

test("reconnecting one SSH host leaves another host, a container and the local folder with the same path untouched", async () => {
  const window = restartWindow();
  await window.reconnect(sshEntryA);
  await window.reconnect(dockerEntry);

  assert.equal(window.tabFor(sshEntryA)?.remoteSessionId, "remote-session-1");
  assert.equal(window.tabFor(dockerEntry)?.remoteSessionId, "remote-session-2");
  assert.equal(window.tabFor(sshEntryB)?.remoteSessionId, undefined);
  assert.equal(window.tabFor(devcontainerEntry)?.remoteSessionId, undefined);
  const localTab = window.workspaceTabs().find((tab) => !tab.workspaceIdentity);
  assert.ok(localTab, "the local folder is still a local tab");
  assert.equal(localTab.remoteSessionId, undefined);
  assert.equal(localTab.remoteTarget, undefined);
  assert.deepEqual(
    window.connects.map((call) =>
      call.target.kind === "ssh" ? `${call.target.host}:${call.target.port}` : call.target.kind,
    ),
    ["build-a.example:22", "docker"],
    "only the chosen identities were connected",
  );
});

test("a folder that now resolves elsewhere is refused instead of opening another identity", async () => {
  const movedPath = "/data/me/project";
  const window = restartWindow({
    canonicalPath: (path) => (path === SHARED_PATH ? movedPath : path),
  });

  await window.reconnect(sshEntryA);

  assert.deepEqual(window.disposed, ["remote-session-1"], "the new session is closed");
  assert.equal(window.workspaceTabs().length, 5, "no tab for the other folder appears");
  assert.equal(
    window.tabFor(sshEntryA)?.remoteSessionId,
    undefined,
    "the saved workspace stays disconnected",
  );
  assert.equal(
    window.workspaceTabs().some((tab) => tab.workspacePath === movedPath),
    false,
  );
  const saved = window.savedEntry(sshEntryA);
  assert.equal(saved?.workspaceIdentity, sshEntryA.workspaceIdentity, "the saved identity is kept");
  assert.equal(saved?.workspacePath, SHARED_PATH);
  assert.equal(saved?.lastConnectionStatus, "failed");
  assert.equal(
    saved?.lastConnectionError,
    describeRemoteWorkspaceIdentityChange(SHARED_PATH, movedPath),
  );
  assert.deepEqual(window.toasts, [describeRemoteWorkspaceIdentityChange(SHARED_PATH, movedPath)]);
  assert.match(
    window.toasts[0] ?? "",
    /^\/home\/me\/project now resolves to \/data\/me\/project on this host\. Orvlet did not reconnect/u,
  );
});

test("the readable identity-change message survives a failure to close the new session", async () => {
  const movedPath = "/data/me/project";
  const window = restartWindow({
    canonicalPath: (path) => (path === SHARED_PATH ? movedPath : path),
    disposeError: new Error("remote session dispose IPC failed"),
  });

  await window.reconnect(sshEntryA);

  assert.deepEqual(window.disposed, ["remote-session-1"], "closing the new session was attempted");
  const expected = describeRemoteWorkspaceIdentityChange(SHARED_PATH, movedPath);
  assert.equal(window.savedEntry(sshEntryA)?.lastConnectionError, expected);
  assert.equal(window.savedEntry(sshEntryA)?.workspaceIdentity, sshEntryA.workspaceIdentity);
  assert.deepEqual(window.toasts, [expected], "the user sees why, not the dispose failure");
  assert.equal(window.tabFor(sshEntryA)?.remoteSessionId, undefined);
  assert.equal(window.workspaceTabs().length, 5);
});

test("a remote tab closed while reconnecting is not kept open by a local or remote tab with the same path", async () => {
  const window = restartWindow();
  await window.reconnect(sshEntryA, { closeTabWhileConnecting: true });

  assert.deepEqual(
    window.disposed,
    ["remote-session-1"],
    "the session of the closed tab is closed",
  );
  assert.equal(window.tabFor(sshEntryA), undefined, "the closed tab is not revived");
  assert.equal(window.workspaceTabs().length, 4);
});

test("isRemoteWorkspaceTabOpen matches identity, never the path alone", () => {
  const tabStoreApi = createTabStore(null);
  tabStoreApi.getState().addTab(SHARED_PATH);
  tabStoreApi.getState().addTab(SHARED_PATH, { workspaceIdentity: sshEntryB.workspaceIdentity });
  const tabs = tabStoreApi.getState().tabs;
  assert.equal(isRemoteWorkspaceTabOpen(tabs, sshEntryA), false);
  assert.equal(isRemoteWorkspaceTabOpen(tabs, sshEntryB), true);
  assert.equal(
    isRemoteWorkspaceTabOpen(tabs, { workspacePath: SHARED_PATH }),
    true,
    "the local tab is found by its own key",
  );
});

function hostKeyProblem(kind: SshHostKeyProblem["kind"]): SshHostKeyProblem {
  return {
    kind,
    host: "build-a.example",
    port: 22,
    keyType: "ssh-ed25519",
    fingerprint: "SHA256:AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefg",
  };
}

test("an unknown key of a Dev Container's SSH host asks, and only a confirmed fingerprint is retried", async () => {
  const attempts: RemoteTarget[] = [];
  const prompts: SshHostKeyProblem[] = [];
  const result = await connectWithHostKeyConfirmation(
    devcontainerTarget as RemoteTarget,
    async (target) => {
      attempts.push(target);
      return target.kind === "devcontainer" && target.sshTarget?.confirmedHostKeys?.length
        ? { success: true, value: "dev-session" }
        : { success: false, error: formatSshHostKeyErrorMessage(hostKeyProblem("unknown")) };
    },
    async (problem) => {
      prompts.push(problem);
      return true;
    },
  );
  assert.equal(result.success, true);
  assert.equal(prompts.length, 1);
  assert.equal(attempts.length, 2);
  const retried = attempts[1];
  assert.equal(retried?.kind, "devcontainer");
  assert.deepEqual(
    retried?.kind === "devcontainer" ? retried.sshTarget?.confirmedHostKeys : undefined,
    [{ host: "build-a.example", port: 22, fingerprint: hostKeyProblem("unknown").fingerprint }],
  );
  assert.equal(
    retried?.kind === "devcontainer" ? retried.workspaceFolder : undefined,
    devcontainerTarget.workspaceFolder,
  );
});

test("a declined prompt or a changed key never connects a Dev Container's SSH host", async () => {
  for (const [kind, answer] of [
    ["unknown", false],
    ["changed", true],
  ] as const) {
    const attempts: RemoteTarget[] = [];
    let prompted = 0;
    const result = await connectWithHostKeyConfirmation(
      devcontainerTarget as RemoteTarget,
      async (target) => {
        attempts.push(target);
        return { success: false, error: formatSshHostKeyErrorMessage(hostKeyProblem(kind)) };
      },
      async () => {
        prompted += 1;
        return answer;
      },
    );
    assert.equal(result.success, false);
    assert.equal(attempts.length, 1, `${kind}: no retry`);
    assert.equal(
      prompted,
      kind === "unknown" ? 1 : 0,
      `${kind}: a changed key is never offered for trust`,
    );
  }
});

test("a confirmed fingerprint and SSH secrets are never saved, so a restart cannot reuse them", () => {
  for (const target of [
    {
      ...sshTargetA,
      password: "secret-value",
      confirmedHostKeys: [
        { host: "build-a.example", port: 22, fingerprint: hostKeyProblem("unknown").fingerprint },
      ],
    },
    {
      ...devcontainerTarget,
      sshTarget: {
        ...devcontainerTarget.sshTarget,
        privateKeyPassphrase: "passphrase-value",
        confirmedHostKeys: [
          { host: "build-a.example", port: 22, fingerprint: hostKeyProblem("unknown").fingerprint },
        ],
      },
    },
  ] as RemoteTarget[]) {
    const mutation = buildRemoteWorkspaceSessionMutation({
      remoteSessions: [],
      workspacePath: SHARED_PATH,
      workspaceIdentity: buildRemoteWorkspaceIdentity(SHARED_PATH, target),
      target,
      lastConnectionStatus: "connected",
      touchOpenedAt: true,
    });
    const saved = JSON.stringify(mutation.nextRemoteSessions);
    // Only secure-store key names are saved, never the values or the one-shot host-key answer.
    assert.doesNotMatch(
      saved,
      /confirmedHostKeys|SHA256:|"password":|"privateKeyPassphrase":|secret-value|passphrase-value/u,
      saved,
    );
  }
});

test("the sidebar names each remote workspace's connection, so equal paths stay distinguishable", () => {
  assert.deepEqual(
    getRemoteWorkspaceTooltipDetails({ workspacePath: SHARED_PATH, remoteTarget: sshTargetB }),
    {
      connectionLabel: null,
      alias: null,
      hostLabel: "me@build-b.example:2222",
      projectFolder: null,
      workspacePath: SHARED_PATH,
    },
  );
  assert.equal(
    getRemoteWorkspaceTooltipDetails({ workspacePath: SHARED_PATH, remoteTarget: dockerTarget })
      ?.connectionLabel,
    "Docker · web",
  );
  assert.deepEqual(
    getRemoteWorkspaceTooltipDetails({
      workspacePath: SHARED_PATH,
      remoteTarget: devcontainerTarget,
    }),
    {
      connectionLabel: "Dev Container · me@build-a.example",
      alias: null,
      hostLabel: "me@build-a.example:22",
      projectFolder: "/Users/me/project",
      workspacePath: SHARED_PATH,
    },
  );
  assert.equal(
    getRemoteWorkspaceTooltipDetails({ workspacePath: SHARED_PATH }),
    null,
    "a local folder has no connection",
  );
});

test("two remote workspaces with the same path but different identities never show the same tooltip", () => {
  const containerPath = "/workspaces/app";
  const targets: RemoteTarget[] = [
    sshTargetA,
    sshTargetB,
    { ...sshTargetA, port: 2200 },
    { ...sshTargetA, username: "other" },
    dockerTarget,
    { kind: "docker", container: "api" },
    // Two Dev Containers on this Mac for two projects whose container folder is the same.
    { kind: "devcontainer", workspaceFolder: "/Users/me/a/app" },
    { kind: "devcontainer", workspaceFolder: "/Users/me/b/app" },
    // The same project folder through two SSH ports of one host, and through another user.
    {
      kind: "devcontainer",
      workspaceFolder: "/srv/app",
      sshTarget: { kind: "ssh", host: "build-a.example", port: 22, username: "me" },
    },
    {
      kind: "devcontainer",
      workspaceFolder: "/srv/app",
      sshTarget: { kind: "ssh", host: "build-a.example", port: 2222, username: "me" },
    },
    {
      kind: "devcontainer",
      workspaceFolder: "/srv/app",
      sshTarget: { kind: "ssh", host: "build-a.example", port: 22, username: "ci" },
    },
    {
      kind: "devcontainer",
      workspaceFolder: "/srv/other/app",
      sshTarget: { kind: "ssh", host: "build-a.example", port: 22, username: "me" },
    },
  ];
  const identities = targets.map((target) => buildRemoteWorkspaceIdentity(containerPath, target));
  assert.equal(new Set(identities).size, targets.length, "the fixture holds distinct identities");
  const tooltips = targets.map((target) =>
    JSON.stringify(
      getRemoteWorkspaceTooltipDetails({ workspacePath: containerPath, remoteTarget: target }),
    ),
  );
  for (let left = 0; left < targets.length; left += 1) {
    for (let right = left + 1; right < targets.length; right += 1) {
      assert.notEqual(
        tooltips[left],
        tooltips[right],
        `${identities[left]} and ${identities[right]} look the same`,
      );
    }
  }
});
