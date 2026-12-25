// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/sshKeeperRejoinWindow.row1749.test.tsx
//
// Row 1749 (specs/ssh-remote-workspaces.md, "Keeping tasks running while disconnected"): the real
// `useRemoteWorkspaceHistory` hook in a DOM, with a recorded preload bridge. An unexpected loss of an
// SSH session in a window that has a keeper is rejoined by the app with the stored credentials and no
// prompt; the notices say what happened. Real servers: not run here (owner step in the row's receipt).
import {
  mountRemoteWorkspaceWindow,
  type RemoteWorkspacePlatform,
} from "./remoteWorkspaceWindowHarness.row816.js";
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildRemoteWorkspaceIdentity,
  stripRemoteTargetSecrets,
  type RemoteTarget,
  type RemoteTargetSnapshot,
  type RemoteWorkspaceSessionEntry,
} from "@orvlet/shared";
import type { IServiceAccessor } from "@orvlet/services";
import { registerRemoteWorkspaceSession } from "../src/store/remoteWorkspaceSessionStore.js";

const PATH = "/home/me/project";
const target = { kind: "ssh", host: "keep.example", port: 22, username: "me", passwordCredentialKey: "row1749:password" } as const satisfies RemoteTargetSnapshot;
const entry: RemoteWorkspaceSessionEntry = {
  kind: "remote",
  workspacePath: PATH,
  workspaceIdentity: buildRemoteWorkspaceIdentity(PATH, target as RemoteTarget),
  target,
  lastOpenedAt: 1_700_000_000_001,
  lastConnectionStatus: "connected",
};
const SETTINGS = JSON.stringify({ lastWorkspaceSession: [entry], lastActiveTabIndex: 0 });

interface Bridge {
  platform: RemoteWorkspacePlatform;
  connects: Array<{ requestId?: string; trigger?: string; confirmedHostKeys?: unknown }>;
  failNext: { error?: string };
  keeperNext: { state?: { resumed: boolean; detachedMs?: number } };
  emitLog: { current?: (entry: { requestId?: string; keeper?: { resumed: boolean; detachedMs?: number }; message: string }) => void };
}

function bridge(): Bridge {
  const state: Bridge = {
    connects: [],
    failNext: {},
    keeperNext: {},
    emitLog: {},
    platform: undefined as never,
  };
  let nextSession = 0;
  state.platform = {
    connectRemote: async (connectTarget, requestId, context) => {
      state.connects.push({
        requestId,
        trigger: context?.connectTrigger,
        confirmedHostKeys: (connectTarget as { confirmedHostKeys?: unknown }).confirmedHostKeys,
      });
      if (state.failNext.error) {
        const error = state.failNext.error;
        state.failNext = {};
        return { success: false, error };
      }
      if (state.keeperNext.state) {
        // Main forwards the host's log over IPC, after the window registered the attempt.
        await new Promise((resolve) => setTimeout(resolve, 80));
        state.emitLog.current?.({ requestId, keeper: state.keeperNext.state, message: "keeper state" });
        state.keeperNext = {};
      }
      nextSession += 1;
      const sessionId = `keeper-session-${nextSession}`;
      const services = {
        fileService: { resolvePath: async ({ path }: { path: string }) => path },
        orvletTaskService: { listPinnedTasks: async () => [], listTaskList: async () => ({ items: [], total: 0 }) },
      } as unknown as IServiceAccessor;
      setTimeout(() => registerRemoteWorkspaceSession({ sessionId, target: stripRemoteTargetSecrets(connectTarget), services }), 50);
      return { success: true, sessionId };
    },
    bindRemoteWorkspaceSessionContext: async () => undefined,
    disposeRemoteSession: async () => undefined,
  };
  return state;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await wait(25);
  }
}
const bodyText = () => testDom.window.document.body.textContent ?? "";

async function connectedWindow(b: Bridge) {
  // This installation had a keeper for this SSH connection group before.
  testDom.window.localStorage.clear();
  const window = await mountRemoteWorkspaceWindow({
    settingsJson: SETTINGS,
    platform: b.platform,
    answerConfirmation: () => false,
    loadCredential: async () => "stored-secret",
  });
  b.emitLog.current = (log) => window.emitConnectionLog(log);
  b.keeperNext.state = { resumed: false };
  await window.reconnect(entry.workspaceIdentity!);
  await until(() => Boolean(window.tabFor(entry.workspaceIdentity!)?.remoteSessionId), "the first connection");
  return window;
}

test("an unexpected loss is rejoined by the app after the first delay, without a prompt", async () => {
  const b = bridge();
  const window = await connectedWindow(b);
  try {
    const firstSession = window.tabFor(entry.workspaceIdentity!)!.remoteSessionId!;
    assert.equal(b.connects.length, 1);
    b.keeperNext.state = { resumed: true, detachedMs: 125_000 };
    await window.emitRemoteSessionClosed({ sessionId: firstSession, reason: "host-exit", exitCode: 255, signal: null });
    assert.equal(window.tabFor(entry.workspaceIdentity!)?.remoteSessionId, undefined, "disconnected while it is tried");
    await wait(500);
    assert.equal(b.connects.length, 1, "nothing before the 2 second delay");
    await until(() => b.connects.length === 2, "the rejoin attempt");
    assert.equal(b.connects[1]!.trigger, "reconnect");
    await until(() => Boolean(window.tabFor(entry.workspaceIdentity!)?.remoteSessionId), "the rejoined tab");
    assert.notEqual(window.tabFor(entry.workspaceIdentity!)!.remoteSessionId, firstSession);
    await until(() => bodyText().includes("Rejoined me@keep.example; your tasks kept running while you were away for 2 minutes"), "the rejoin notice");
    assert.equal(window.confirmations.length, 0, "no prompt");
  } finally {
    await window.unmount();
  }
});

test("a host key that needs the user's trust ends the attempts and shows how to continue; no prompt appears", async () => {
  const b = bridge();
  const window = await connectedWindow(b);
  try {
    const sessionId = window.tabFor(entry.workspaceIdentity!)!.remoteSessionId!;
    b.failNext.error = "Authentication failed: all configured authentication methods failed";
    await window.emitRemoteSessionClosed({ sessionId, reason: "host-exit", exitCode: 255, signal: null });
    await until(() => b.connects.length === 2, "the attempt");
    await until(() => bodyText().includes("Could not rejoin me@keep.example without your input"), "the stop notice");
    await wait(2_600);
    assert.equal(b.connects.length, 2, "no further attempt");
    assert.equal(window.confirmations.length, 0);
  } finally {
    await window.unmount();
  }
});

test("when the kept server is gone the user is told and can open the tasks", async () => {
  const b = bridge();
  const window = await connectedWindow(b);
  try {
    const sessionId = window.tabFor(entry.workspaceIdentity!)!.remoteSessionId!;
    b.keeperNext.state = { resumed: false };
    await window.emitRemoteSessionClosed({ sessionId, reason: "host-exit", exitCode: 255, signal: null });
    await until(() => bodyText().includes("The remote process on me@keep.example ended while you were away"), "the gone notice");
    assert.ok(bodyText().includes("Open tasks"));
  } finally {
    await window.unmount();
  }
});

test("without a keeper the loss is handled as before: nothing reconnects by itself", async () => {
  const b = bridge();
  testDom.window.localStorage.clear();
  const window = await mountRemoteWorkspaceWindow({
    settingsJson: SETTINGS,
    platform: b.platform,
    answerConfirmation: () => false,
    loadCredential: async () => "stored-secret",
  });
  try {
    await window.reconnect(entry.workspaceIdentity!); // no keeper state is ever reported
    await until(() => Boolean(window.tabFor(entry.workspaceIdentity!)?.remoteSessionId), "the connection");
    const sessionId = window.tabFor(entry.workspaceIdentity!)!.remoteSessionId!;
    await window.emitRemoteSessionClosed({ sessionId, reason: "host-exit", exitCode: 255, signal: null });
    await wait(2_600);
    assert.equal(b.connects.length, 1);
    assert.equal(window.tabFor(entry.workspaceIdentity!)?.remoteSessionId, undefined);
    assert.equal(window.savedEntry(entry.workspaceIdentity!)?.lastConnectionStatus, "failed", "recorded as failed, as before");
  } finally {
    await window.unmount();
  }
});
