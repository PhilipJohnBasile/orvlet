// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/remoteWorkspaceSidebarReconnect.row816.test.tsx
//
// Ledger row 816: the sidebar Reconnect as wired in production (specs/ssh-remote-workspaces.md,
// "Restart and reconnect"). The window renderer here is the real `useRemoteWorkspaceHistory` hook in a
// DOM, driven through `handleReconnectRemoteWorkspace(workspaceKey)` exactly as WorkspaceSidebarItem
// calls it: runReconnectRemoteWorkspace -> confirmDevContainerStart -> collectSshReconnectGroup ->
// reconnectRemoteWorkspaceGroup -> runReconnectRemoteWorkspaceEntry -> connectRemoteWorkspaceTarget
// (host-key prompt, waitForRemoteWorkspaceSessionReady) -> reconnectRemoteWorkspaceHistoryEntry. Only
// the preload bridge is a recorded stand-in; it delivers each session's service port after
// `connectRemote` returns, as Main's port attachment can. Real servers: tests/remote-shell-restart-reconnect.row816.test.ts.
import {
  mountRemoteWorkspaceWindow,
  type RemoteWorkspacePlatform,
} from "./remoteWorkspaceWindowHarness.row816.js";
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildRemoteWorkspaceIdentity,
  formatSshHostKeyErrorMessage,
  stripRemoteTargetSecrets,
  type RemoteTarget,
  type RemoteTargetSnapshot,
  type RemoteWorkspaceSessionEntry,
  type SshHostKeyProblem,
} from "@orvlet/shared";
import type { IServiceAccessor } from "@orvlet/services";
import type { ConfirmDialogRequest } from "../src/store/confirmDialogStore.js";
import { describeRemoteWorkspaceIdentityChange } from "../src/root/reconnectRemoteWorkspaceHistoryEntry.js";
import {
  getRemoteWorkspaceSession,
  registerRemoteWorkspaceSession,
} from "../src/store/remoteWorkspaceSessionStore.js";

const SHARED_PATH = "/home/me/project";
const TOOLS_PATH = "/home/me/tools";
const PASSWORD_A1 = "password-of-first-workspace";

const sshA = { kind: "ssh", host: "build-a.example", port: 22, username: "me" } as const;
const targets = {
  sshA1: { ...sshA, passwordCredentialKey: "row816:ssh-a1:password" },
  sshA2: { ...sshA, passwordCredentialKey: "row816:ssh-a2:password" },
  sshAOtherPort: { kind: "ssh", host: "build-a.example", port: 2222, username: "me" },
  sshB: { kind: "ssh", host: "build-b.example", port: 22, username: "me" },
  docker: { kind: "docker", container: "web" },
  devcontainer: {
    kind: "devcontainer",
    workspaceFolder: "/Users/me/project",
    sshTarget: { kind: "ssh", host: "build-a.example", port: 22, username: "me" },
  },
} as const satisfies Record<string, RemoteTargetSnapshot>;

function savedEntry(
  target: RemoteTargetSnapshot,
  workspacePath: string,
  openedAt: number,
): RemoteWorkspaceSessionEntry {
  return {
    kind: "remote",
    workspacePath,
    workspaceIdentity: buildRemoteWorkspaceIdentity(workspacePath, target as RemoteTarget),
    target,
    lastOpenedAt: openedAt,
    lastConnectionStatus: "connected",
  };
}

const entries = {
  sshA1: savedEntry(targets.sshA1, SHARED_PATH, 1_700_000_000_001),
  sshA2: savedEntry(targets.sshA2, TOOLS_PATH, 1_700_000_000_002),
  sshAOtherPort: savedEntry(targets.sshAOtherPort, SHARED_PATH, 1_700_000_000_003),
  sshB: savedEntry(targets.sshB, SHARED_PATH, 1_700_000_000_004),
  docker: savedEntry(targets.docker, SHARED_PATH, 1_700_000_000_005),
  devcontainer: savedEntry(targets.devcontainer, SHARED_PATH, 1_700_000_000_006),
};

/** settings.json as the previous run wrote it: a local folder and six remote workspaces. */
const SAVED_SETTINGS = JSON.stringify({
  lastWorkspaceSession: [{ kind: "local", workspacePath: SHARED_PATH }, ...Object.values(entries)],
  lastActiveTabIndex: 0,
});

const DEV_HOST_KEY: SshHostKeyProblem = {
  kind: "unknown",
  host: "build-a.example",
  port: 22,
  keyType: "ssh-ed25519",
  fingerprint: "SHA256:Row816DevContainerHostKeyFingerprint0123456789",
};

interface ConnectCall {
  target: RemoteTarget;
  requestId?: string;
  context?: { workspacePath: string; workspaceIdentity?: string; connectTrigger?: string };
  sessionId?: string;
}

/** The preload bridge: records calls and delivers each session's service port a little later. */
function recordedBridge(
  options: {
    canonicalPath?: (target: RemoteTarget, path: string) => string;
    devContainerHostKnown?: boolean;
    disposeError?: Error;
  } = {},
) {
  const connects: ConnectCall[] = [];
  const disposed: string[] = [];
  const binds: unknown[] = [];
  let nextSession = 0;
  const platform: RemoteWorkspacePlatform = {
    connectRemote: async (target, requestId, context) => {
      const call: ConnectCall = { target, requestId, context };
      connects.push(call);
      const hop = target.kind === "devcontainer" ? target.sshTarget : undefined;
      if (
        hop &&
        !options.devContainerHostKnown &&
        !hop.confirmedHostKeys?.some((key) => key.fingerprint === DEV_HOST_KEY.fingerprint)
      ) {
        return { success: false, error: formatSshHostKeyErrorMessage(DEV_HOST_KEY) };
      }
      nextSession += 1;
      const sessionId = `remote-session-${nextSession}`;
      call.sessionId = sessionId;
      const services = {
        fileService: {
          resolvePath: async ({ path }: { path: string }) =>
            options.canonicalPath?.(target, path) ?? path,
        },
        orvletTaskService: {
          listPinnedTasks: async () => [],
          listTaskList: async () => ({ items: [], total: 0 }),
        },
      } as unknown as IServiceAccessor;
      setTimeout(() => {
        registerRemoteWorkspaceSession({
          sessionId,
          target: stripRemoteTargetSecrets(target),
          services,
        });
      }, 120);
      return { success: true, sessionId };
    },
    bindRemoteWorkspaceSessionContext: async (context) => {
      binds.push(context);
    },
    disposeRemoteSession: async (sessionId) => {
      disposed.push(sessionId);
      if (options.disposeError) throw options.disposeError;
    },
  };
  return { platform, connects, disposed, binds };
}

const isDevContainerStart = (request: ConfirmDialogRequest) =>
  request.title.startsWith("Start the Dev Container");
const isHostKeyPrompt = (request: ConfirmDialogRequest) =>
  request.testId === "ssh-host-key-confirm";

async function restartedWindow(
  bridge: ReturnType<typeof recordedBridge>,
  answer: (request: ConfirmDialogRequest) => boolean = () => true,
) {
  const loadedCredentials: string[] = [];
  const window = await mountRemoteWorkspaceWindow({
    settingsJson: SAVED_SETTINGS,
    platform: bridge.platform,
    answerConfirmation: answer,
    loadCredential: async (key) => {
      loadedCredentials.push(key);
      return key === targets.sshA1.passwordCredentialKey ? PASSWORD_A1 : null;
    },
  });
  return Object.assign(window, { loadedCredentials });
}

function connectedTabs(window: Awaited<ReturnType<typeof restartedWindow>>) {
  return window.workspaceTabs().filter((tab) => tab.remoteSessionId);
}

test("after a restart every workspace with the same path is its own disconnected sidebar row and nothing connects", async () => {
  const bridge = recordedBridge();
  const window = await restartedWindow(bridge);
  try {
    const tabs = window.workspaceTabs();
    assert.equal(tabs.length, 7, "one local and six remote workspaces");
    assert.equal(
      new Set(tabs.map((tab) => tab.workspaceIdentity?.trim() || tab.workspacePath)).size,
      7,
    );
    assert.deepEqual(connectedTabs(window), []);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(bridge.connects, [], "a restart opens no connection by itself");
    assert.deepEqual(window.confirmations, []);
  } finally {
    await window.unmount();
  }
});

test("Reconnect on an SSH workspace reconnects it and the other disconnected workspaces of that SSH connection, each under its own identity", async () => {
  const bridge = recordedBridge();
  const window = await restartedWindow(bridge);
  try {
    const restoredA1 = window.tabFor(entries.sshA1.workspaceIdentity!);
    const restoredA2 = window.tabFor(entries.sshA2.workspaceIdentity!);
    assert.ok(restoredA1 && restoredA2);

    await window.reconnect(entries.sshA1.workspaceIdentity!);

    // The pressed workspace connects first; its sibling on the same SSH connection follows.
    assert.deepEqual(
      bridge.connects.map((call) => call.context),
      [
        {
          workspacePath: SHARED_PATH,
          workspaceIdentity: entries.sshA1.workspaceIdentity,
          connectTrigger: "reconnect",
        },
        {
          workspacePath: TOOLS_PATH,
          workspaceIdentity: entries.sshA2.workspaceIdentity,
          connectTrigger: "reconnect",
        },
      ],
    );
    // The sibling reuses the pressed workspace's credential once its Host is ready; its own is not read.
    assert.deepEqual(window.loadedCredentials, [targets.sshA1.passwordCredentialKey]);
    assert.ok(
      bridge.connects.every(
        (call) => call.target.kind === "ssh" && call.target.password === PASSWORD_A1,
      ),
    );
    assert.ok(
      bridge.connects.every(
        (call) =>
          call.target.kind === "ssh" &&
          call.target.port === 22 &&
          call.target.host === "build-a.example",
      ),
    );
    assert.notEqual(bridge.connects[0]?.requestId, bridge.connects[1]?.requestId);

    const a1 = window.tabFor(entries.sshA1.workspaceIdentity!);
    const a2 = window.tabFor(entries.sshA2.workspaceIdentity!);
    assert.equal(a1?.id, restoredA1.id, "the restored row itself is reconnected");
    assert.equal(a2?.id, restoredA2.id);
    assert.equal(a1?.remoteSessionId, bridge.connects[0]?.sessionId);
    assert.equal(a2?.remoteSessionId, bridge.connects[1]?.sessionId);
    // The renderer waited for each session's service port before using it.
    assert.ok(
      getRemoteWorkspaceSession(a1.remoteSessionId!) &&
        getRemoteWorkspaceSession(a2.remoteSessionId!),
    );
    assert.equal(
      window.tabStoreApi.getState().activeWorkspaceIdentity,
      entries.sshA1.workspaceIdentity,
      "only the pressed row is activated",
    );
    assert.equal(window.workspaceTabs().length, 7, "no tab was added");
    assert.deepEqual(
      connectedTabs(window).map((tab) => tab.workspaceIdentity),
      [entries.sshA1.workspaceIdentity, entries.sshA2.workspaceIdentity],
      "another port, another host, the container, the Dev Container and the local folder stay disconnected",
    );
    assert.equal(window.savedEntries().length, 6, "no history entry was added");
    for (const entry of [entries.sshA1, entries.sshA2]) {
      const saved = window.savedEntry(entry.workspaceIdentity!);
      assert.equal(saved?.lastConnectionStatus, "connected");
      assert.equal(saved?.workspacePath, entry.workspacePath);
    }
    assert.doesNotMatch(
      window.settingsJson(),
      new RegExp(PASSWORD_A1, "u"),
      "no secret is written to settings",
    );
    assert.deepEqual(
      bridge.binds,
      [],
      "a reconnect does not rebind the workspace to another identity",
    );
    assert.deepEqual(bridge.disposed, []);
  } finally {
    await window.unmount();
  }
});

test("Reconnect on another port, another host or a container connects only that workspace", async () => {
  const bridge = recordedBridge();
  const window = await restartedWindow(bridge);
  try {
    for (const entry of [entries.sshAOtherPort, entries.sshB, entries.docker]) {
      const before = bridge.connects.length;
      await window.reconnect(entry.workspaceIdentity!);
      assert.deepEqual(
        bridge.connects.slice(before).map((call) => call.context?.workspaceIdentity),
        [entry.workspaceIdentity],
      );
      assert.ok(window.tabFor(entry.workspaceIdentity!)?.remoteSessionId);
    }
    assert.deepEqual(
      bridge.connects.map((call) =>
        call.target.kind === "ssh" ? `${call.target.host}:${call.target.port}` : call.target.kind,
      ),
      ["build-a.example:2222", "build-b.example:22", "docker"],
    );
    for (const entry of [entries.sshA1, entries.sshA2, entries.devcontainer]) {
      assert.equal(window.tabFor(entry.workspaceIdentity!)?.remoteSessionId, undefined);
    }
    const localTab = window.workspaceTabs().find((tab) => !tab.workspaceIdentity);
    assert.equal(localTab?.remoteSessionId, undefined);
    assert.equal(localTab?.remoteTarget, undefined);
  } finally {
    await window.unmount();
  }
});

test("a Dev Container reconnect asks to start the container and, for an unknown SSH host key, to trust it", async () => {
  // Declining the start connects nothing.
  const declined = recordedBridge();
  const declinedWindow = await restartedWindow(
    declined,
    (request) => !isDevContainerStart(request),
  );
  try {
    await declinedWindow.reconnect(entries.devcontainer.workspaceIdentity!);
    assert.equal(declinedWindow.confirmations.filter(isDevContainerStart).length, 1);
    assert.deepEqual(declined.connects, []);
    assert.equal(
      declinedWindow.tabFor(entries.devcontainer.workspaceIdentity!)?.remoteSessionId,
      undefined,
    );
    assert.equal(
      declinedWindow.savedEntry(entries.devcontainer.workspaceIdentity!)?.lastConnectionStatus,
      "connected",
      "the entry is unchanged",
    );
  } finally {
    await declinedWindow.unmount();
  }

  // Declining the unknown host key connects nothing either.
  const untrusted = recordedBridge();
  const untrustedWindow = await restartedWindow(untrusted, (request) => !isHostKeyPrompt(request));
  try {
    await untrustedWindow.reconnect(entries.devcontainer.workspaceIdentity!);
    assert.equal(untrustedWindow.confirmations.filter(isHostKeyPrompt).length, 1);
    assert.equal(untrusted.connects.length, 1, "no retry without a confirmed fingerprint");
    assert.equal(
      untrustedWindow.tabFor(entries.devcontainer.workspaceIdentity!)?.remoteSessionId,
      undefined,
    );
    assert.equal(
      untrustedWindow.savedEntry(entries.devcontainer.workspaceIdentity!)?.lastConnectionStatus,
      "failed",
    );
  } finally {
    await untrustedWindow.unmount();
  }

  // Confirming both reconnects exactly this Dev Container with the confirmed fingerprint.
  const trusted = recordedBridge();
  const trustedWindow = await restartedWindow(trusted);
  try {
    const restored = trustedWindow.tabFor(entries.devcontainer.workspaceIdentity!);
    await trustedWindow.reconnect(entries.devcontainer.workspaceIdentity!);
    assert.deepEqual(
      trustedWindow.confirmations.map((request) =>
        isDevContainerStart(request)
          ? "start"
          : isHostKeyPrompt(request)
            ? "host-key"
            : request.title,
      ),
      ["start", "host-key"],
    );
    assert.equal(trusted.connects.length, 2);
    const retried = trusted.connects[1]?.target;
    assert.deepEqual(
      retried?.kind === "devcontainer" ? retried.sshTarget?.confirmedHostKeys : undefined,
      [{ host: DEV_HOST_KEY.host, port: DEV_HOST_KEY.port, fingerprint: DEV_HOST_KEY.fingerprint }],
    );
    const reconnected = trustedWindow.tabFor(entries.devcontainer.workspaceIdentity!);
    assert.equal(reconnected?.id, restored?.id);
    assert.equal(reconnected?.remoteSessionId, trusted.connects[1]?.sessionId);
    assert.deepEqual(
      connectedTabs(trustedWindow).map((tab) => tab.workspaceIdentity),
      [entries.devcontainer.workspaceIdentity],
    );
    assert.doesNotMatch(
      trustedWindow.settingsJson(),
      /confirmedHostKeys|SHA256:/u,
      "the trust answer is not saved",
    );
  } finally {
    await trustedWindow.unmount();
  }
});

test("a reconnect whose folder now resolves elsewhere is refused with the readable reason, even when closing the new session fails", async () => {
  const movedPath = "/data/me/project";
  for (const disposeError of [undefined, new Error("dispose-remote-session IPC failed")]) {
    const bridge = recordedBridge({
      canonicalPath: (target, path) =>
        target.kind === "docker" && path === SHARED_PATH ? movedPath : path,
      disposeError,
    });
    const window = await restartedWindow(bridge);
    try {
      await window.reconnect(entries.docker.workspaceIdentity!);
      assert.deepEqual(
        bridge.disposed,
        [bridge.connects[0]?.sessionId],
        "the new session is closed",
      );
      assert.equal(
        getRemoteWorkspaceSession(bridge.connects[0]!.sessionId!),
        null,
        "the renderer forgets it too",
      );
      assert.equal(window.tabFor(entries.docker.workspaceIdentity!)?.remoteSessionId, undefined);
      assert.equal(window.workspaceTabs().length, 7);
      assert.equal(
        window.workspaceTabs().some((tab) => tab.workspacePath === movedPath),
        false,
      );
      const saved = window.savedEntry(entries.docker.workspaceIdentity!);
      assert.equal(saved?.lastConnectionStatus, "failed");
      assert.equal(
        saved?.lastConnectionError,
        describeRemoteWorkspaceIdentityChange(SHARED_PATH, movedPath),
      );
      assert.equal(window.savedEntries().length, 6);
    } finally {
      await window.unmount();
    }
  }
});

test("a session Main reports closed leaves the row disconnected, and Reconnect brings the same row back", async () => {
  const bridge = recordedBridge();
  const window = await restartedWindow(bridge);
  try {
    await window.reconnect(entries.docker.workspaceIdentity!);
    const first = window.tabFor(entries.docker.workspaceIdentity!);
    assert.ok(first?.remoteSessionId);
    await window.emitRemoteSessionClosed({
      sessionId: first.remoteSessionId,
      reason: "host-exit",
      exitCode: 1,
      signal: null,
    });
    assert.equal(window.tabFor(entries.docker.workspaceIdentity!)?.remoteSessionId, undefined);
    assert.equal(
      window.savedEntry(entries.docker.workspaceIdentity!)?.lastConnectionStatus,
      "failed",
    );

    await window.reconnect(entries.docker.workspaceIdentity!);
    const second = window.tabFor(entries.docker.workspaceIdentity!);
    assert.equal(second?.id, first.id);
    assert.ok(second?.remoteSessionId && second.remoteSessionId !== first.remoteSessionId);
    assert.equal(
      window.savedEntry(entries.docker.workspaceIdentity!)?.lastConnectionStatus,
      "connected",
    );
    assert.deepEqual(
      connectedTabs(window).map((tab) => tab.workspaceIdentity),
      [entries.docker.workspaceIdentity],
    );
  } finally {
    await window.unmount();
  }
});
