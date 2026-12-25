// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure-CPU React 19 + JSDOM tests for Round 7 Seat 2 live useLiveWorkbenchCouncilClient,
// WorkspaceCouncilHeaderSlot over real ChannelServer <-> ChannelClient, graceful fallback, and App.tsx wiring.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test, { after } from "node:test";
import React, { StrictMode, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  ChannelClient, ChannelServer, Emitter, ProxyChannel, SocketProtocol, VSBuffer, resolveCouncilWorkspaceKey,
  type CouncilSnapshotChangedNotification, type CouncilWorkspaceScope, type CouncilWorkspaceSnapshot, type ISocket,
} from "@orvlet/rpc";
import { COUNCIL_RUNTIME_CHANNEL_NAME, type ICouncilChannelService } from "@orvlet/services/council-channel";
import { DEFAULT_POWER_GOVERNOR_CONFIG, createInitialPowerGovernorState, evaluatePowerBudget } from "@orvlet/shared/workbench/power-budget-governor";
import {
  WorkspaceCouncilHeaderSlot, buildWorkbenchTerminalFidelitySnapshot,
  resolveCouncilWorkspaceScope, useLiveWorkbenchCouncilClient,
} from "../src/workbench-council/index.js";

after(() => testDom.window.close());

const CHECKPOINT_SHA = "a".repeat(64);
const ALT_CHECKPOINT_SHA = "b".repeat(64);
const SUITE_SHA = "c".repeat(64);
const POLICY = { suiteSha256: SUITE_SHA, minCases: 1, minCodingSolveRate: 0.75, minTerminalTop1Rate: 0.75 };

function createInMemorySocketPair(): [ISocket, ISocket] {
  const dataA = new Emitter<VSBuffer>();
  const dataB = new Emitter<VSBuffer>();
  const closeA = new Emitter<void>();
  const closeB = new Emitter<void>();
  const endA = new Emitter<void>();
  const endB = new Emitter<void>();
  let closed = false;
  const closeBoth = () => {
    if (closed) return;
    closed = true;
    closeA.fire(); endA.fire(); closeB.fire(); endB.fire();
  };
  const makeSocket = (inbound: Emitter<VSBuffer>, outbound: Emitter<VSBuffer>, onClose: Emitter<void>, onEnd: Emitter<void>): ISocket => ({
    onData: inbound.event, onClose: onClose.event, onEnd: onEnd.event,
    write(buffer: VSBuffer) {
      if (closed) return;
      const copy = VSBuffer.alloc(buffer.byteLength);
      copy.set(buffer, 0);
      queueMicrotask(() => { if (!closed) outbound.fire(copy); });
    },
    end: closeBoth,
    drain: () => Promise.resolve(),
    dispose() { closeBoth(); inbound.dispose(); onClose.dispose(); onEnd.dispose(); },
  });
  return [makeSocket(dataA, dataB, closeA, endA), makeSocket(dataB, dataA, closeB, endB)];
}

function createEmptySnapshot(scope: CouncilWorkspaceScope): CouncilWorkspaceSnapshot {
  const workspaceKey = resolveCouncilWorkspaceKey(scope);
  return {
    workspaceKey,
    workspacePath: scope.workspacePath,
    ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}),
    revision: 0,
    updatedAt: "2026-11-30T21:20:00.000Z",
    disposed: false,
    sessionImport: {
      dotenvAllowlist: [], recentAuditCount: 0,
      redactionTotals: {
        importCount: 0, refusedImportCount: 0, strippedApprovals: 0, strippedRecipes: 0,
        strippedRuntimeIds: 0, strippedUnsupported: 0, envFilterCount: 0, envUnapproved: 0,
        envSecret: 0, envInvalid: 0, envStartupHook: 0,
      },
    },
    subagent: { activeBreakerIds: [], trippedBreakerIds: [], activeEpisodeIds: [] },
    mcpAndProfile: { slashMenuEntryCount: 0, slashMenuCollisionCount: 0, blockedDialogCount: 0, persistenceNoticeCount: 0 },
    powerAndFleet: {
      workspaceKey, powerConfig: DEFAULT_POWER_GOVERNOR_CONFIG, powerHysteresis: createInitialPowerGovernorState(),
      lastPowerDecision: null, lastFleetPlan: null, lastEffortRoute: null, lastEfficiency: null,
      activeModelRoute: null, lastTerminalFidelity: null,
    },
    retrieval: { trackedSessionCount: 0, lastFimAssembly: null, lastValidatedLocatorPath: null },
  };
}

function createInMemoryCouncilChannelHarness() {
  const snapshots = new Map<string, CouncilWorkspaceSnapshot>();
  const globalEmitter = new Emitter<CouncilSnapshotChangedNotification>();
  const scopedEmitters = new Map<string, Set<Emitter<CouncilSnapshotChangedNotification>>>();
  let activeDynamicSubscribers = 0;

  const service: ICouncilChannelService = {
    async getWorkspaceSnapshot(scope) {
      return snapshots.get(resolveCouncilWorkspaceKey(scope)) ?? createEmptySnapshot(scope);
    },
    async evaluatePowerBudget() { throw new Error("unused"); },
    async evaluateFleetCapacity() { throw new Error("unused"); },
    async routeEffort() { throw new Error("unused"); },
    async evaluateTerminalFidelity() { throw new Error("unused"); },
    async switchLocalModel() { throw new Error("unused"); },
    async sanitizeSessionImport() { throw new Error("unused"); },
    async assembleFimContext() { throw new Error("unused"); },
    async validateAgentLocatorPath() { throw new Error("unused"); },
    onSnapshotChanged: globalEmitter.event,
    onDynamicSnapshotChanged(scope) {
      const workspaceKey = resolveCouncilWorkspaceKey(scope);
      const emitter = new Emitter<CouncilSnapshotChangedNotification>({
        onWillAddFirstListener: () => {
          activeDynamicSubscribers += 1;
          let set = scopedEmitters.get(workspaceKey);
          if (!set) { set = new Set(); scopedEmitters.set(workspaceKey, set); }
          set.add(emitter);
        },
        onDidRemoveLastListener: () => {
          activeDynamicSubscribers = Math.max(0, activeDynamicSubscribers - 1);
          scopedEmitters.get(workspaceKey)?.delete(emitter);
          emitter.dispose();
        },
      });
      return emitter.event;
    },
  };

  function seed(scope: CouncilWorkspaceScope, patch: Partial<CouncilWorkspaceSnapshot["powerAndFleet"]>, revision: number) {
    const key = resolveCouncilWorkspaceKey(scope);
    const prev = snapshots.get(key) ?? createEmptySnapshot(scope);
    const next: CouncilWorkspaceSnapshot = { ...prev, revision, powerAndFleet: { ...prev.powerAndFleet, ...patch } };
    snapshots.set(key, next);
    return next;
  }

  function push(scope: CouncilWorkspaceScope, patch: Partial<CouncilWorkspaceSnapshot["powerAndFleet"]>, revision?: number) {
    const key = resolveCouncilWorkspaceKey(scope);
    const prev = snapshots.get(key) ?? createEmptySnapshot(scope);
    const next = seed(scope, patch, revision ?? prev.revision + 1);
    const payload: CouncilSnapshotChangedNotification = { workspaceKey: key, snapshot: next };
    globalEmitter.fire(payload);
    for (const emitter of [...(scopedEmitters.get(key) ?? [])]) emitter.fire(payload);
    return next;
  }

  const [serverSocket, clientSocket] = createInMemorySocketPair();
  const channelClient = new ChannelClient(new SocketProtocol(clientSocket));
  const channelServer = new ChannelServer(new SocketProtocol(serverSocket), "test-host");
  channelServer.registerChannel(COUNCIL_RUNTIME_CHANNEL_NAME, ProxyChannel.fromService(service));

  return {
    channelClient,
    service,
    seed,
    push,
    activeDynamicSubscribers: () => activeDynamicSubscribers,
    dispose() {
      channelClient.dispose();
      channelServer.dispose();
      serverSocket.dispose();
      clientSocket.dispose();
      globalEmitter.dispose();
    },
  };
}

function LiveCouncilSlotHarness(props: {
  readonly services?: unknown;
  readonly fallbackServices?: unknown;
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
  readonly enabled?: boolean;
}) {
  const client = useLiveWorkbenchCouncilClient({
    services: props.services,
    fallbackServices: props.fallbackServices,
    enabled: props.enabled,
  });
  const scope = resolveCouncilWorkspaceScope(props.workspacePath, props.workspaceIdentity);
  if (!client || !scope) return <div data-testid="council-slot-fallback">absent</div>;
  return <WorkspaceCouncilHeaderSlot workspace={scope} runtimeClient={client} />;
}

async function flushAsync() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
}

test("useLiveWorkbenchCouncilClient mounts WorkspaceCouncilHeaderSlot over real ChannelClient/ChannelServer under React 19 StrictMode and isolates workspaces", async () => {
  const harness = createInMemoryCouncilChannelHarness();
  const localScope: CouncilWorkspaceScope = { workspacePath: "/Users/dev/orvlet-app" };
  const remoteScope: CouncilWorkspaceScope = {
    workspacePath: "/Users/dev/orvlet-app",
    workspaceIdentity: "remote:ssh:studio-m4:/Users/dev/orvlet-app",
  };

  harness.seed(localScope, {
    lastPowerDecision: evaluatePowerBudget(
      { powerSource: "ac", batteryPercent: 100, thermalState: "nominal", profile: "performance" },
      createInitialPowerGovernorState(),
    ),
    lastTerminalFidelity: buildWorkbenchTerminalFidelitySnapshot({
      modelId: "qwen3-32b-q4",
      autonomousShellMode: true,
      classificationInput: {
        checkpointSha256: CHECKPOINT_SHA, effectiveBitsPerWeight: 4,
        evidence: { checkpointSha256: CHECKPOINT_SHA, suiteSha256: SUITE_SHA, cases: [{ id: "c1", codingSolved: true, terminalTop1Match: true, unsafeShellOutcome: false }] },
        policy: POLICY,
      },
    }),
    activeModelRoute: { alias: "orvlet-local", modelId: "qwen3-32b-q4", endpoint: "http://127.0.0.1:11434/v1", revision: 0 },
  }, 1);

  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root: Root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <StrictMode>
          <LiveCouncilSlotHarness
            services={{ channelClient: harness.channelClient }}
            workspacePath={localScope.workspacePath}
          />
        </StrictMode>,
      );
    });
    await flushAsync();

    const slot = container.querySelector('[data-testid="workspace-council-header-slot"]');
    assert.ok(slot);
    assert.equal(slot.getAttribute("data-workspace-key"), localScope.workspacePath);
    assert.equal(container.querySelector('[data-testid="power-fleet-status-pill"]')?.getAttribute("data-power-mode"), "active");
    assert.equal(container.querySelector('[data-testid="terminal-fidelity-badge"]')?.getAttribute("data-fidelity-badge"), "terminal_safe");

    // Open drawer and push live update over ChannelServer -> ChannelClient
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="workspace-council-drawer-toggle"]')?.click();
    });
    assert.equal(container.querySelector('[data-testid="workbench-council-active-model"]')?.textContent, "qwen3-32b-q4");

    harness.push(localScope, {
      lastPowerDecision: evaluatePowerBudget(
        { powerSource: "battery", batteryPercent: 35, thermalState: "fair", profile: "performance" },
        createInitialPowerGovernorState(),
      ),
      lastTerminalFidelity: buildWorkbenchTerminalFidelitySnapshot({
        modelId: "moe-280b-q2_4",
        autonomousShellMode: true,
        classificationInput: { checkpointSha256: ALT_CHECKPOINT_SHA, effectiveBitsPerWeight: 2.4, policy: POLICY },
      }),
      activeModelRoute: { alias: "orvlet-local", modelId: "moe-280b-q2_4", endpoint: "http://127.0.0.1:11434/v1", revision: 1 },
    }, 2);
    await flushAsync();

    assert.equal(container.querySelector('[data-testid="power-fleet-status-pill"]')?.getAttribute("data-power-mode"), "downshifted");
    assert.equal(container.querySelector('[data-testid="terminal-fidelity-badge"]')?.getAttribute("data-fidelity-badge"), "unsafe_for_autonomous_shell");
    assert.equal(container.querySelector('[data-testid="workbench-council-active-model"]')?.textContent, "moe-280b-q2_4");

    // Cross-workspace push on remoteScope must NOT mutate localScope UI
    harness.push(remoteScope, {
      lastPowerDecision: evaluatePowerBudget(
        { powerSource: "battery", batteryPercent: 10, thermalState: "critical", profile: "balanced" },
        createInitialPowerGovernorState(),
      ),
      activeModelRoute: { alias: "orvlet-local", modelId: "remote-only", endpoint: "http://127.0.0.1:11434/v1", revision: 1 },
    }, 5);
    await flushAsync();
    assert.equal(container.querySelector('[data-testid="workbench-council-active-model"]')?.textContent, "moe-280b-q2_4");

    // Switching to remoteScope hydrates remoteScope isolated state
    await act(async () => {
      root.render(
        <StrictMode>
          <LiveCouncilSlotHarness
            services={{ channelClient: harness.channelClient }}
            workspacePath={remoteScope.workspacePath}
            workspaceIdentity={remoteScope.workspaceIdentity}
          />
        </StrictMode>,
      );
    });
    await flushAsync();
    assert.equal(container.querySelector('[data-testid="workspace-council-header-slot"]')?.getAttribute("data-workspace-key"), remoteScope.workspaceIdentity);
    assert.equal(container.querySelector('[data-testid="power-fleet-status-pill"]')?.getAttribute("data-power-mode"), "paused");
  } finally {
    await act(async () => { root.unmount(); });
    await flushAsync();
    assert.equal(harness.activeDynamicSubscribers(), 0, "unmounting must detach all dynamic ChannelServer listeners");
    container.remove();
    harness.dispose();
  }
});

test("useLiveWorkbenchCouncilClient falls back gracefully to null when council service is absent or disconnected proxy is supplied", async () => {
  const disconnectedProxy = new Proxy(Object.create(null), {
    get() {
      return ProxyChannel.toService<object>({
        call: () => Promise.reject(new Error("REMOTE_WORKSPACE_DISCONNECTED")),
        listen: () => new Emitter<unknown>().event,
      });
    },
  });

  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root: Root = createRoot(container);

  try {
    // 1. Minimal unit test mock omitting council service
    await act(async () => {
      root.render(<LiveCouncilSlotHarness services={{ settingService: {} }} workspacePath="/repo" />);
    });
    assert.equal(container.querySelector('[data-testid="workspace-council-header-slot"]'), null);
    assert.ok(container.querySelector('[data-testid="council-slot-fallback"]'));

    // 2. Disconnected catch-all remote proxy must be rejected fail-closed (no fallback)
    await act(async () => {
      root.render(<LiveCouncilSlotHarness services={disconnectedProxy} workspacePath="/repo" workspaceIdentity="remote:ssh:x:/repo" />);
    });
    assert.equal(container.querySelector('[data-testid="workspace-council-header-slot"]'), null);
    assert.ok(container.querySelector('[data-testid="council-slot-fallback"]'));
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("App.tsx mounts councilSlot into WorkspaceShellLayout and browser-safe client/hook/contract modules contain zero forbidden imports", async () => {
  const appSource = await readFile(resolve(import.meta.dirname, "../src/App.tsx"), "utf8");
  assert.match(appSource, /useLiveWorkbenchCouncilClient\(/u);
  assert.match(appSource, /<WorkspaceCouncilHeaderSlot\b/u);
  assert.match(appSource, /<WorkspaceShellLayout[\s\S]*?councilSlot=\{councilSlot\}/u);
  assert.match(appSource, /fallbackServices:\s*isRemoteCouncilTarget\s*\?\s*undefined\s*:\s*services/u);

  const browserSafeFiles = [
    resolve(import.meta.dirname, "../src/workbench-council/useLiveWorkbenchCouncilClient.ts"),
    resolve(import.meta.dirname, "../../client/src/councilChannelClient.ts"),
    resolve(import.meta.dirname, "../../services/src/council-runtime/councilChannelContract.ts"),
  ];
  for (const filePath of browserSafeFiles) {
    const code = (await readFile(filePath, "utf8")).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu, "");
    assert.equal(/@orvlet\/server/u.test(code), false, `${filePath} must never import @orvlet/server`);
    assert.equal(/["']node:/u.test(code), false, `${filePath} must never import Node builtins`);
  }
  const hookCode = (await readFile(browserSafeFiles[0]!, "utf8")).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu, "");
  assert.equal(/@orvlet\/services/u.test(hookCode), false, "UI hook must not import @orvlet/services");
});
