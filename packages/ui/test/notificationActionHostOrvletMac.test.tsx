// Run with: pnpm --dir packages/ui exec tsx --test test/notificationActionHostOrvletMac.test.tsx
// Verifies MAC-17 actionable notification parity in OrvletMac (`isDesktop: false, isMacDesktop: true`):
// narrow mount gate in App.tsx, real NotificationActionHost execution over V4 conversation leases,
// and fail-closed handling of deny, cancellation, expired requests, locked Mac, high-risk approvals,
// and wrong-window actions.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type {
  IPlatformService,
  TaskNotificationAction,
  TaskNotificationActionResult,
} from "@orvlet/shared";
import {
  V4_WIRE_PROTOCOL_VERSION,
  type CommandEnvelope,
  type ConversationSnapshot,
  type PendingInteraction,
} from "@orvlet/shared/orvlet-protocol-v4";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import {
  NotificationActionHost,
  shouldMountNotificationActionHost,
} from "../src/NotificationActionHost.js";
import { useOrvletSessionStore } from "../src/store/orvletSessionStore.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { useTaskQueryCacheStore } from "../src/store/taskQueryCacheStore.js";
import { acquireWorkspaceConnection } from "../src/v4/workspaceConnectionRegistry.js";

async function settle(predicate: () => boolean, label: string) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  }
  assert.fail(`Timed out waiting for: ${label}`);
}

function makePermission(
  interactionId: string,
  overrides: { summary?: string; detail?: unknown } = {},
): PendingInteraction {
  return {
    interactionId,
    kind: "permission",
    anchorRowId: null,
    createdAt: 1,
    payload: {
      kind: "permission",
      toolCallId: `call-${interactionId}`,
      toolName: "Bash",
      summary: overrides.summary ?? "Tool has side effects and requires approval",
      detail: overrides.detail ?? { command: "pnpm test" },
      options: [
        { optionId: "allow", kind: "allowOnce", label: "Allow once" },
        { optionId: "always", kind: "allowAlways", label: "Always allow" },
        { optionId: "deny", kind: "deny", label: "Deny" },
      ],
      fullAccessOption: { optionId: "fullAccess", kind: "custom", label: "Full access" },
    },
  } as PendingInteraction;
}

function makeQuestion(interactionId: string): PendingInteraction {
  return {
    interactionId,
    kind: "userInput",
    anchorRowId: null,
    createdAt: 1,
    payload: { kind: "userInput", prompt: "Which branch?", freeText: true },
  } as PendingInteraction;
}

function makeSnapshot(sessionId: string, pendingInteractions: PendingInteraction[]): ConversationSnapshot {
  return {
    protocolVersion: V4_WIRE_PROTOCOL_VERSION,
    sessionId,
    logEpoch: "epoch-1",
    seq: 1,
    revision: 1,
    meta: { title: "OrvletMac notification task" },
    control: {},
    availability: {},
    inputRouting: {},
    config: {},
    usage: {},
    queue: { items: [] },
    pendingInteractions,
    pendingCommands: [],
    backgroundWorks: [],
    goal: null,
    plan: null,
    rows: { window: [], firstRowId: 1, totalCount: 0 },
  } as unknown as ConversationSnapshot;
}

function createHarness(workspacePath: string) {
  const subscribedSessions: string[] = [];
  const unsubscribedIds: string[] = [];
  const sentCommands: CommandEnvelope[] = [];
  const reportedResults: TaskNotificationActionResult[] = [];
  let actionListener: ((action: TaskNotificationAction) => void) | null = null;
  let subSeq = 0;

  const agent = {
    async helloConversationV4() {
      return {
        kind: "hello",
        protocolVersion: V4_WIRE_PROTOCOL_VERSION,
        connectionId: "conn-mac-1",
        clientMode: "desktop-continuous",
        deliveryProfile: "continuous",
        serverTime: Date.now(),
        capabilities: {
          nativeDialogs: false,
          localTerminal: false,
          binaryFrames: false,
          compression: "none",
        },
        auth: {},
      };
    },
    async initializeConversationV4() {},
    async subscribeConversationV4(input: { sessionId: string }) {
      subscribedSessions.push(input.sessionId);
      subSeq += 1;
      return {
        ack: {
          subscriptionId: `sub-${subSeq}`,
          mode: "snapshot",
          logEpoch: "epoch-1",
        },
      };
    },
    async unsubscribeConversationV4(input: { subscriptionId: string }) {
      unsubscribedIds.push(input.subscriptionId);
    },
    async sendConversationCommandV4({ envelope }: { envelope: CommandEnvelope }) {
      sentCommands.push(envelope);
      return {
        commandId: envelope.commandId,
        status: "accepted" as const,
        revisionAtDecision: 2,
      };
    },
    onDynamicConversationFrame: () => () => ({ dispose() {} }),
    onDynamicSessionsIndexFrame: () => () => ({ dispose() {} }),
    onAgentRuntimeRestarted: () => ({ dispose() {} }),
  };

  const platform = {
    onTaskNotificationAction: (handler: (action: TaskNotificationAction) => void) => {
      actionListener = handler;
      return () => {
        actionListener = null;
      };
    },
    reportTaskNotificationActionResult: (result: TaskNotificationActionResult) => {
      reportedResults.push(result);
    },
  } as unknown as IPlatformService;

  const services = { orvletAgentService: agent } as unknown as IServiceAccessor;
  const connection = acquireWorkspaceConnection({ workspacePath }, agent as never);
  connection.activateRemoteService();

  const pushSnapshot = async (sessionId: string, pendingInteractions: PendingInteraction[]) => {
    const lease = connection.layer.acquire(sessionId);
    await settle(
      () => lease.store.getState().subscriptionId !== null,
      `subscription ack for ${sessionId}`,
    );
    const snapshot = makeSnapshot(sessionId, pendingInteractions);
    const subId = lease.store.getState().subscriptionId!;
    lease.store.handleFrame(
      {
        topic: `conversation/${sessionId}`,
        subscriptionId: subId,
        fromSeq: 0,
        toSeq: 1,
        sentAt: new Date().toISOString(),
        payload: { kind: "snapshot", snapshot },
      },
      { deliveryKind: "initial" },
    );
    return lease;
  };

  return {
    platform,
    services,
    connection,
    subscribedSessions,
    unsubscribedIds,
    sentCommands,
    reportedResults,
    pushSnapshot,
    emitAction: (action: unknown) => actionListener?.(action as TaskNotificationAction),
    hasListener: () => actionListener !== null,
  };
}

function resetStores(workspacePath: string, taskIds: string[]) {
  useOrvletSessionStore.setState({
    workspaces: {
      [workspacePath]: {
        activeTaskId: taskIds[0] ?? null,
        taskListCache: taskIds.map((taskId) => ({
          taskId,
          workspacePath,
          title: `Task ${taskId}`,
          updatedAt: Date.now(),
        })),
      } as never,
    },
  });
  useTaskQueryCacheStore.setState({ taskMetaByEntityKey: {} });
}

test("MAC-17: App mount gate mounts NotificationActionHost in OrvletMac without setting isDesktop or enabling Electron-only hosts", async () => {
  const withActionBridge = { onTaskNotificationAction: () => () => {} };

  assert.equal(
    shouldMountNotificationActionHost({
      isDesktop: false,
      isMacDesktop: true,
      platform: withActionBridge,
    }),
    true,
  );
  assert.equal(
    shouldMountNotificationActionHost({
      isDesktop: false,
      isMacDesktop: true,
      platform: {},
    }),
    false,
  );
  assert.equal(
    shouldMountNotificationActionHost({
      isDesktop: true,
      isMacDesktop: true,
      platform: withActionBridge,
    }),
    true,
  );
  assert.equal(
    shouldMountNotificationActionHost({
      isDesktop: true,
      isMacDesktop: false,
      platform: withActionBridge,
    }),
    true,
  );
  // Plain browser web never mounts NotificationActionHost even if a test/mock platform sets a hook.
  assert.equal(
    shouldMountNotificationActionHost({
      isDesktop: false,
      isMacDesktop: false,
      platform: withActionBridge,
    }),
    false,
  );

  // Source-level boundary check on App.tsx: NotificationActionHost uses the narrow gate while
  // Electron-only hosts remain strictly gated on `isDesktop`.
  const appSource = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.match(
    appSource,
    /shouldMountNotificationActionHost\(\{\s*isDesktop,\s*isMacDesktop,\s*platform\s*\}\)\s*\?\s*\(\s*<NotificationActionHost \/>\s*\)\s*:\s*null/u,
  );
  for (const electronOnlyHost of [
    "RemoteControlHost",
    "TaskShareHost",
    "McpBridgeHost",
    "ApiToolHost",
    "ApiVideoHost",
    "CollabHost",
    "CollabPeerHost",
    "ProjectShareHost",
    "LanRelayHost",
    "MessagingChannelsHost",
    "QuickEntryConversationHost",
    "SpotlightTaskReporter",
    "CompanionPetReporter",
    "EngineResourceHudHost",
  ]) {
    assert.match(
      appSource,
      new RegExp(`\\{isDesktop \\? <${electronOnlyHost} \\/> : null\\}`, "u"),
      `${electronOnlyHost} must remain strictly gated on isDesktop`,
    );
  }
});

test("MAC-17: NotificationActionHost under OrvletMac handles one-time approve, deny, high-risk fallback, and reply", async () => {
  const workspacePath = "/Users/me/orvlet-mac-workspace-1";
  resetStores(workspacePath, ["task-approve", "task-high-risk", "task-question"]);
  const harness = createHarness(workspacePath);
  const leases = [
    await harness.pushSnapshot("task-approve", [makePermission("req-allow")]),
    await harness.pushSnapshot("task-high-risk", [
      makePermission("req-hr", { summary: "High risk tools require explicit approval" }),
    ]),
    await harness.pushSnapshot("task-question", [makeQuestion("q-1")]),
  ];

  const mountNode = testDom.window.document.createElement("div");
  testDom.window.document.body.append(mountNode);
  const root = createRoot(mountNode);

  try {
    const isDesktop = false;
    const isMacDesktop = true;
    await act(async () => {
      root.render(
        <ServiceProvider services={harness.services}>
          <PlatformProvider platform={harness.platform}>
            <TabStoreProvider>
              {shouldMountNotificationActionHost({ isDesktop, isMacDesktop, platform: harness.platform }) ? (
                <NotificationActionHost snapshotTimeoutMs={80} />
              ) : null}
            </TabStoreProvider>
          </PlatformProvider>
        </ServiceProvider>,
      );
    });
    assert.equal(harness.hasListener(), true);

    // 1. Safe one-time Approve resolves via resolveInteraction with allowOnce optionId.
    await act(async () => {
      harness.emitAction({
        actionId: "mac-notif-1",
        taskId: "task-approve",
        requestId: "req-allow",
        action: "approve",
      });
    });
    await settle(() => harness.reportedResults.length === 1, "one-time approve settles");
    assert.deepEqual(harness.reportedResults[0], { actionId: "mac-notif-1", outcome: "done" });
    assert.equal(harness.sentCommands[0]?.type, "resolveInteraction");
    assert.deepEqual(harness.sentCommands[0]?.payload, {
      interactionId: "req-allow",
      answer: { optionId: "allow" },
    });

    // 2. High-risk Approve fails closed to `open` without sending a command.
    await act(async () => {
      harness.emitAction({
        actionId: "mac-notif-2",
        taskId: "task-high-risk",
        requestId: "req-hr",
        action: "approve",
      });
    });
    await settle(() => harness.reportedResults.length === 2, "high-risk approve opens task");
    assert.deepEqual(harness.reportedResults[1], { actionId: "mac-notif-2", outcome: "open" });
    assert.equal(harness.sentCommands.length, 1);

    // 3. Deny on the same high-risk permission still resolves safely with the deny option.
    await act(async () => {
      harness.emitAction({
        actionId: "mac-notif-3",
        taskId: "task-high-risk",
        requestId: "req-hr",
        action: "deny",
      });
    });
    await settle(() => harness.reportedResults.length === 3, "high-risk deny resolves");
    assert.deepEqual(harness.reportedResults[2], { actionId: "mac-notif-3", outcome: "done" });
    assert.deepEqual(harness.sentCommands[1]?.payload, {
      interactionId: "req-hr",
      answer: { optionId: "deny" },
    });

    // 4. Plain free-text Reply to question trims and resolves via resolveInteraction.
    await act(async () => {
      harness.emitAction({
        actionId: "mac-notif-4",
        taskId: "task-question",
        requestId: "q-1",
        action: "reply",
        text: "  main  ",
      });
    });
    await settle(() => harness.reportedResults.length === 4, "question reply resolves");
    assert.deepEqual(harness.reportedResults[3], { actionId: "mac-notif-4", outcome: "done" });
    assert.deepEqual(harness.sentCommands[2]?.payload, {
      interactionId: "q-1",
      answer: { freeText: "main" },
    });
  } finally {
    await act(async () => root.unmount());
    mountNode.remove();
    for (const lease of leases) lease.release();
    harness.connection.layer.dispose();
    harness.connection.release();
    useOrvletSessionStore.setState({ workspaces: {} });
  }
});

test("MAC-17: NotificationActionHost fails closed on expired request, wrong-window task, locked/cancelled payloads, and unmount cancellation", async () => {
  const workspacePath = "/Users/me/orvlet-mac-workspace-2";
  resetStores(workspacePath, ["task-live", "task-silent"]);
  const harness = createHarness(workspacePath);
  const liveLease = await harness.pushSnapshot("task-live", [makePermission("req-current")]);

  const mountNode = testDom.window.document.createElement("div");
  testDom.window.document.body.append(mountNode);
  const root = createRoot(mountNode);

  try {
    await act(async () => {
      root.render(
        <ServiceProvider services={harness.services}>
          <PlatformProvider platform={harness.platform}>
            <TabStoreProvider>
              <NotificationActionHost snapshotTimeoutMs={60} />
            </TabStoreProvider>
          </PlatformProvider>
        </ServiceProvider>,
      );
    });

    // 1. Expired / mismatched requestId reports `stale` and sends NO command.
    await act(async () => {
      harness.emitAction({
        actionId: "mac-stale-1",
        taskId: "task-live",
        requestId: "req-expired",
        action: "approve",
      });
    });
    await settle(() => harness.reportedResults.length === 1, "expired request settles as stale");
    assert.deepEqual(harness.reportedResults[0], { actionId: "mac-stale-1", outcome: "stale" });
    assert.equal(harness.sentCommands.length, 0);

    // 2. Wrong-window task never subscribes or steals another window's lease, and reports `open`.
    const subscriptionsBeforeWrongWindow = harness.subscribedSessions.length;
    await act(async () => {
      harness.emitAction({
        actionId: "mac-wrong-win-1",
        taskId: "task-in-other-window",
        requestId: "req-other",
        action: "approve",
      });
    });
    assert.deepEqual(harness.reportedResults[1], { actionId: "mac-wrong-win-1", outcome: "open" });
    assert.equal(harness.subscribedSessions.length, subscriptionsBeforeWrongWindow);
    assert.equal(harness.sentCommands.length, 0);

    // 3. Cancelled, locked Mac, and missing-requestId payloads are rejected at schema boundary.
    await act(async () => {
      harness.emitAction({
        actionId: "mac-cancelled",
        taskId: "task-live",
        requestId: "req-current",
        action: "cancel",
      });
      harness.emitAction({
        actionId: "mac-locked",
        taskId: "task-live",
        requestId: "req-current",
        action: "approve",
        locked: true,
      });
      harness.emitAction({
        actionId: "mac-no-req",
        taskId: "task-live",
        action: "approve",
      });
    });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
    assert.equal(harness.reportedResults.length, 2);
    assert.equal(harness.sentCommands.length, 0);

    // 4. Task whose snapshot never arrives times out fail-closed to `open` without approving.
    await act(async () => {
      harness.emitAction({
        actionId: "mac-timeout-1",
        taskId: "task-silent",
        requestId: "req-missing-snap",
        action: "approve",
      });
    });
    await settle(() => harness.reportedResults.length === 3, "missing snapshot times out to open");
    assert.deepEqual(harness.reportedResults[2], { actionId: "mac-timeout-1", outcome: "open" });
    assert.equal(harness.sentCommands.length, 0);

    // 5. Unmounting while an action is waiting for a snapshot cancels cleanly with zero commands.
    await act(async () => {
      harness.emitAction({
        actionId: "mac-unmount-cancel",
        taskId: "task-silent",
        requestId: "req-in-flight",
        action: "approve",
      });
    });
    await act(async () => root.unmount());
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(harness.reportedResults.length, 3);
    assert.equal(harness.sentCommands.length, 0);
  } finally {
    mountNode.remove();
    liveLease.release();
    harness.connection.layer.dispose();
    harness.connection.release();
    useOrvletSessionStore.setState({ workspaces: {} });
  }
});
