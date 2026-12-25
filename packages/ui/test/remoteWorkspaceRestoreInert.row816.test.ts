// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/remoteWorkspaceRestoreInert.row816.test.ts
//
// Ledger row 816 (WSL sessions) and the remote-session restart gate: a restart restores saved
// remote workspaces as disconnected tabs only. WSL entries saved by the retired Windows build keep
// their identity and history unchanged, nothing reconnects or replays, and workspaces with the
// same path but different identities are never merged (specs/standalone-desktop.md, "Platform
// support"; AGENTS.md workspace identity rule).
import assert from "node:assert/strict";
import test from "node:test";
import type { AppSettings, RemoteWorkspaceSessionEntry } from "@orvlet/shared";
import { getRemoteWorkspaceSessionEntries } from "../src/lib/remoteWorkspaceHistory.js";
import {
  buildRemoteWorkspacePersistPatch,
  restorePersistedRemoteWorkspaceSessions,
} from "../src/root/remoteWorkspaceSessionPersistence.js";
import { createTabStore, isWorkspaceTab } from "../src/store/tabStore.js";

const SHARED_PATH = "/home/me/project";

const wslEntry = {
  kind: "remote",
  workspacePath: SHARED_PATH,
  workspaceIdentity: `remote:wsl:Ubuntu:me:${SHARED_PATH}`,
  target: { kind: "wsl", distro: "Ubuntu", user: "me" },
  lastOpenedAt: 1_700_000_000_000,
  lastConnectionStatus: "connected",
} as const;

const legacyWslEntry = {
  kind: "remote",
  workspacePath: "/root/app",
  workspaceIdentity: "remote:wsl:Debian:/root/app",
  target: { kind: "wsl", distro: "Debian" },
  lastOpenedAt: 1_700_000_000_001,
  lastConnectionStatus: "failed",
  lastConnectionError: "wsl.exe exited",
} as const;

// An SSH workspace on another machine with exactly the same folder path as the WSL one.
const sshEntry = {
  kind: "remote",
  workspacePath: SHARED_PATH,
  workspaceIdentity: `remote:ssh:build.example:22:me:${SHARED_PATH}`,
  target: { kind: "ssh", host: "build.example", port: 22, username: "me" },
  lastOpenedAt: 1_700_000_000_002,
  lastConnectionStatus: "connected",
} as const;

function settingsWith(entries: readonly unknown[]): AppSettings {
  return {
    lastWorkspaceSession: [{ kind: "local", workspacePath: "/work/alpha" }, ...entries],
    lastActiveTabIndex: 0,
  } as unknown as AppSettings;
}

test("restart restores saved WSL and SSH workspaces as disconnected tabs keyed by identity", () => {
  const settings = settingsWith([wslEntry, legacyWslEntry, sshEntry]);
  const tabStoreApi = createTabStore(null);
  restorePersistedRemoteWorkspaceSessions({ settings, tabStoreApi });

  const tabs = tabStoreApi.getState().tabs.filter(isWorkspaceTab);
  assert.deepEqual(
    tabs.map((tab) => tab.workspaceIdentity?.trim() || tab.workspacePath),
    ["/work/alpha", wslEntry.workspaceIdentity, legacyWslEntry.workspaceIdentity, sshEntry.workspaceIdentity],
  );
  // Same folder path, different machines: two tabs, never merged by path.
  assert.equal(tabs.filter((tab) => tab.workspacePath === SHARED_PATH).length, 2);
  for (const tab of tabs.slice(1)) {
    assert.ok(tab.remoteTarget, "the saved target is kept on the tab");
    // No runtime session: the tab is restored stopped. Connecting needs the user's Reconnect.
    assert.equal(tab.remoteSessionId, undefined);
  }
  assert.equal(tabs[1]?.remoteTarget?.kind, "wsl");
  assert.equal(tabs[3]?.remoteTarget?.kind, "ssh");
});

test("the next write keeps every saved remote entry, its identity and its last result unchanged", () => {
  const settings = settingsWith([wslEntry, legacyWslEntry, sshEntry]);
  const tabStoreApi = createTabStore(null);
  restorePersistedRemoteWorkspaceSessions({ settings, tabStoreApi });
  const remoteSessions: RemoteWorkspaceSessionEntry[] = getRemoteWorkspaceSessionEntries(settings);

  const patch = buildRemoteWorkspacePersistPatch(tabStoreApi.getState(), remoteSessions);
  assert.deepEqual(patch.lastWorkspaceSession, settings.lastWorkspaceSession);
  // Nothing in the saved entries is a command or a credential that a restart could replay.
  const written = JSON.stringify(patch.lastWorkspaceSession);
  assert.doesNotMatch(written, /"(command|commands|input|password|privateKeyPassphrase|token)"/u);
});

test("with remote connections hidden by policy, no remote tab is restored but the entries are kept", () => {
  const settings = settingsWith([wslEntry, sshEntry]);
  const tabStoreApi = createTabStore(null);
  restorePersistedRemoteWorkspaceSessions({ settings, tabStoreApi, allowRemoteWorkspaceRestore: false });

  const tabs = tabStoreApi.getState().tabs.filter(isWorkspaceTab);
  assert.deepEqual(tabs.map((tab) => tab.workspacePath), ["/work/alpha"]);
  const patch = buildRemoteWorkspacePersistPatch(tabStoreApi.getState(), getRemoteWorkspaceSessionEntries(settings));
  assert.deepEqual(patch.lastWorkspaceSession, settings.lastWorkspaceSession);
});
