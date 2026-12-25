// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure-CPU React 19 + JSDOM tests proving live WorkspaceCouncilHeaderSlot + WorkbenchCouncilDrawer reactivity from CouncilRuntimeClient over JSON-RPC transport and WorkspaceShellLayout councilSlot mount.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test, { after } from "node:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  createCouncilRuntimeClient,
  type CouncilRpcNotificationHandler,
  type CouncilRpcTransport,
} from "@orvlet/client";
import {
  COUNCIL_RPC_METHODS,
  COUNCIL_RPC_NOTIFICATIONS,
  Emitter,
  resolveCouncilWorkspaceKey,
  type CouncilWorkspaceScope,
  type CouncilWorkspaceSnapshot,
} from "@orvlet/rpc";
import type { IServiceAccessor } from "@orvlet/services";
import { TID_WORKSPACE_HEADER, type GitRepositorySummary } from "@orvlet/shared";
import {
  createComposerReclaimState,
  submitComposerDraft,
} from "@orvlet/shared/workbench/composer-reclaim-and-scoping";
import {
  DEFAULT_POWER_GOVERNOR_CONFIG,
  createInitialPowerGovernorState,
  evaluatePowerBudget,
} from "@orvlet/shared/workbench/power-budget-governor";
import { buildPromptTurnSnapshot } from "@orvlet/shared/workbench/prompt-cache-inspector";
import {
  appendTrajectoryCheckpoint,
  createTrajectoryStore,
} from "@orvlet/shared/workbench/trajectory-time-travel";
import { DEFAULT_CLOUD_REFERENCE_RATE_CARDS } from "@orvlet/shared/workbench/zero-egress-and-savings";
import { planFleetConcurrencyCapacity } from "@orvlet/shared/wave-a/fleet-capacity-and-effort-router";
import type { WorkspaceShellLayout } from "../src/app-shell/WorkspaceShellLayout.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { WorkspaceHeader } from "../src/WorkspaceHeader.js";
import {
  WorkspaceCouncilHeaderSlot,
  buildWorkbenchTerminalFidelitySnapshot,
  type WorkbenchCouncilRuntimeClient,
} from "../src/workbench-council/index.js";

after(() => testDom.window.close());

// Compile-time check: WorkspaceShellLayout accepts optional councilSlot?: React.ReactNode
type _ShellLayoutCouncilSlotProp = React.ComponentProps<typeof WorkspaceShellLayout>["councilSlot"];
const _verifyCouncilSlotOptional: _ShellLayoutCouncilSlotProp = undefined;
void _verifyCouncilSlotOptional;

const CHECKPOINT_SHA = "a".repeat(64);
const ALT_CHECKPOINT_SHA = "b".repeat(64);
const SUITE_SHA = "c".repeat(64);
const POLICY = { suiteSha256: SUITE_SHA, minCases: 2, minCodingSolveRate: 0.75, minTerminalTop1Rate: 0.75 };

interface MountedCtx {
  container: HTMLDivElement;
  rerender: (element: React.ReactElement) => Promise<void>;
  byTestId: <T extends HTMLElement = HTMLElement>(id: string) => T;
  queryTestId: <T extends HTMLElement = HTMLElement>(id: string) => T | null;
}

async function withMounted(element: React.ReactElement, run: (ctx: MountedCtx) => Promise<void> | void) {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root: Root = createRoot(container);
  const queryTestId = <T extends HTMLElement = HTMLElement>(id: string): T | null =>
    container.querySelector<T>(`[data-testid="${id}"]`);
  const byTestId = <T extends HTMLElement = HTMLElement>(id: string): T => {
    const el = queryTestId<T>(id);
    assert.ok(el, `missing data-testid="${id}"`);
    return el;
  };
  const rerender = async (next: React.ReactElement) => {
    await act(async () => { root.render(next); });
  };
  try {
    await rerender(element);
    await run({ container, rerender, byTestId, queryTestId });
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
}

function buildFleetPlan(physicalGiB = 2.0) {
  const gib = 2 ** 30;
  return planFleetConcurrencyCapacity({
    unifiedRamGiB: 64,
    reservedGiB: 12,
    greenHeadroomGiB: 8,
    models: [{ id: "qwen3-32b-q4", residentWeightsGiB: 18 }],
    lanes: [{ id: "coding", modelId: "qwen3-32b-q4", baseSessions: 1, contextTokens: 32_768, kvKiBPerToken: 64 }],
    additionalLaneId: "coding",
    wear: {
      before: { atMs: 1_000, logicalCacheBytes: 1_000_000, physicalSsdBytes: 1_000_000 },
      after: {
        atMs: 3_601_000,
        logicalCacheBytes: 1_000_000 + Math.round(1.5 * gib),
        physicalSsdBytes: 1_000_000 + Math.round(physicalGiB * gib),
      },
      nowMs: 3_602_000,
      maxSampleAgeMs: 4_000_000,
      maxWriteGiBPerHour: 10,
      maxWriteAmplification: 3,
    },
  });
}

function createEmptySnapshot(scope: CouncilWorkspaceScope): CouncilWorkspaceSnapshot {
  const workspaceKey = resolveCouncilWorkspaceKey(scope);
  return {
    workspaceKey,
    workspacePath: scope.workspacePath,
    ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}),
    revision: 0,
    updatedAt: "2026-11-30T20:20:00.000Z",
    disposed: false,
    sessionImport: {
      dotenvAllowlist: [],
      recentAuditCount: 0,
      redactionTotals: {
        importCount: 0, refusedImportCount: 0, strippedApprovals: 0, strippedRecipes: 0,
        strippedRuntimeIds: 0, strippedUnsupported: 0, envFilterCount: 0, envUnapproved: 0,
        envSecret: 0, envInvalid: 0, envStartupHook: 0,
      },
    },
    subagent: { activeBreakerIds: [], trippedBreakerIds: [], activeEpisodeIds: [] },
    mcpAndProfile: { slashMenuEntryCount: 0, slashMenuCollisionCount: 0, blockedDialogCount: 0, persistenceNoticeCount: 0 },
    powerAndFleet: {
      workspaceKey,
      powerConfig: DEFAULT_POWER_GOVERNOR_CONFIG,
      powerHysteresis: createInitialPowerGovernorState(),
      lastPowerDecision: null,
      lastFleetPlan: null,
      lastEffortRoute: null,
      lastEfficiency: null,
      activeModelRoute: null,
      lastTerminalFidelity: null,
    },
    retrieval: { trackedSessionCount: 0, lastFimAssembly: null, lastValidatedLocatorPath: null },
  };
}

function createMockJsonRpcTransport() {
  const snapshots = new Map<string, CouncilWorkspaceSnapshot>();
  const handlers = new Set<CouncilRpcNotificationHandler>();
  const requests: Array<{ method: string; params: unknown }> = [];

  const transport: CouncilRpcTransport = {
    async request(method: string, params: unknown): Promise<unknown> {
      requests.push({ method, params });
      if (method === COUNCIL_RPC_METHODS.getWorkspaceSnapshot) {
        const scope = params as CouncilWorkspaceScope;
        const key = resolveCouncilWorkspaceKey(scope);
        return snapshots.get(key) ?? createEmptySnapshot(scope);
      }
      throw new Error(`Unexpected mocked RPC method: ${method}`);
    },
    onNotification(handler: CouncilRpcNotificationHandler): () => void {
      handlers.add(handler);
      return () => { handlers.delete(handler); };
    },
  };

  function seed(scope: CouncilWorkspaceScope, patch: Partial<CouncilWorkspaceSnapshot["powerAndFleet"]>, revision: number) {
    const key = resolveCouncilWorkspaceKey(scope);
    const prev = snapshots.get(key) ?? createEmptySnapshot(scope);
    const next: CouncilWorkspaceSnapshot = {
      ...prev,
      revision,
      powerAndFleet: { ...prev.powerAndFleet, ...patch },
    };
    snapshots.set(key, next);
    return next;
  }

  function pushNotification(
    scope: CouncilWorkspaceScope,
    patch: Partial<CouncilWorkspaceSnapshot["powerAndFleet"]>,
    revision?: number,
  ) {
    const key = resolveCouncilWorkspaceKey(scope);
    const prev = snapshots.get(key) ?? createEmptySnapshot(scope);
    const next = seed(scope, patch, revision ?? prev.revision + 1);
    for (const handler of [...handlers]) {
      handler(COUNCIL_RPC_NOTIFICATIONS.snapshotChanged, { workspaceKey: key, snapshot: next });
    }
    return next;
  }

  return {
    transport,
    requests,
    seed,
    pushNotification,
    activeListenerCount: () => handlers.size,
  };
}

function createHeaderServicesStub(): IServiceAccessor {
  const noopEvent = new Emitter<unknown>().event;
  return {
    teamRoomsService: {
      getTeamRooms: async () => ({ workspaceKey: "/repo", rooms: [] }),
      onDidChangeTeamRooms: noopEvent,
      onDidStreamTeamRoom: noopEvent,
    },
    environmentService: {
      load: async () => ({ environments: [], selectedId: null, configPath: null, hasConfig: false }),
      listRuns: async () => [],
      detectDevServers: async () => [],
      onDidChangeRun: noopEvent,
    },
    settingService: { getAll: async () => ({}), get: async () => undefined, onDidChange: noopEvent },
    orvletTaskService: { listTasks: async () => ({ items: [], total: 0, hasMore: false }), onDidChangeTasks: noopEvent },
    orvletAgentService: { onEvent: noopEvent },
    gitService: { getSummary: async () => ({ isRepository: false, branchName: null, headRefType: "branch" }) },
  } as unknown as IServiceAccessor;
}

function wrapHeaderProviders(node: React.ReactNode) {
  return (
    <TooltipProvider>
      <PlatformProvider platform={{ getInstalledEditors: async () => [] } as never}>
        <ServiceProvider services={createHeaderServicesStub()}>
          <OrvletIntlProvider>
            <TabStoreProvider>{node}</TabStoreProvider>
          </OrvletIntlProvider>
        </ServiceProvider>
      </PlatformProvider>
    </TooltipProvider>
  );
}

const DEFAULT_GIT_SUMMARY: GitRepositorySummary = {
  isRepository: false,
  branchName: null,
  headRefType: "none",
  rootPath: null,
  ahead: 0,
  behind: 0,
  hasUpstream: false,
} as unknown as GitRepositorySummary;

function buildWorkspaceHeaderProps(overrides?: { councilSlot?: React.ReactNode; workspaceAbsPath?: string; workspaceIdentity?: string }) {
  return {
    variant: "draft" as const,
    councilSlot: overrides?.councilSlot,
    workspaceAbsPath: overrides?.workspaceAbsPath ?? "/Users/dev/orvlet",
    workspaceIdentity: overrides?.workspaceIdentity,
    projectName: "Orvlet",
    activeTaskTitle: "Round 6 council mount test",
    activeTaskId: null,
    activeTraceId: null,
    activeSessionId: null,
    activeTaskProvider: null,
    sessionLogPath: null,
    nativeSessionLogProvider: null,
    nativeSessionLogPath: null,
    nativeSessionLogExists: false,
    nativeSessionLogLoading: false,
    workspaceHeaderState: { selectedProvider: null } as never,
    gitSummary: DEFAULT_GIT_SUMMARY,
    gitDirtyFileCount: 0,
    isSidebarVisible: true,
    isTerminalOpen: false,
    isSidePaneOpen: false,
    sidePaneDock: "right" as const,
    onRefreshGit: () => {},
    onToggleTerminal: () => {},
    onToggleBrowser: () => {},
    onToggleSidePane: () => {},
    onReloadSession: () => {},
    onCreateTask: () => {},
    onOpenWorkspace: () => {},
  };
}

function buildTrajectoryFixture() {
  const store = createTrajectoryStore("main", "Main run", 100);
  return appendTrajectoryCheckpoint(store, {
    branchId: "main", turnId: "t1", createdAtMs: 200,
    promptSummary: "Verify RPC mount", assistantSummary: "Ready",
    toolCalls: [{ id: "c1", name: "read_file", argsHash: "h1", status: "ok", durationMs: 8 }],
    filePatches: [], promptTokens: 200, completionTokens: 60, latencyMs: 95, outcome: "pass",
  });
}

test("WorkspaceCouncilHeaderSlot and WorkbenchCouncilDrawer update reactively from CouncilRuntimeClient over JSON-RPC transport and isolate workspaces", async () => {
  const mock = createMockJsonRpcTransport();
  const client = createCouncilRuntimeClient({ transport: mock.transport });
  // Compile-time structural compatibility verification (zero casts!)
  const runtimeClient: WorkbenchCouncilRuntimeClient = client;

  const localScope: CouncilWorkspaceScope = { workspacePath: "/Users/dev/orvlet" };
  const remoteScope: CouncilWorkspaceScope = {
    workspacePath: "/Users/dev/orvlet",
    workspaceIdentity: "remote:ssh:studio-m4:/Users/dev/orvlet",
  };

  // Seed initial AC active + terminal_safe snapshot for localScope
  mock.seed(
    localScope,
    {
      lastPowerDecision: evaluatePowerBudget(
        { powerSource: "ac", batteryPercent: 100, thermalState: "nominal", profile: "performance" },
        createInitialPowerGovernorState(),
      ),
      lastFleetPlan: buildFleetPlan(2.0),
      lastTerminalFidelity: buildWorkbenchTerminalFidelitySnapshot({
        modelId: "qwen3-32b-q4",
        autonomousShellMode: true,
        classificationInput: {
          checkpointSha256: CHECKPOINT_SHA,
          effectiveBitsPerWeight: 4,
          evidence: {
            checkpointSha256: CHECKPOINT_SHA,
            suiteSha256: SUITE_SHA,
            cases: [
              { id: "c1", codingSolved: true, terminalTop1Match: true, unsafeShellOutcome: false },
              { id: "c2", codingSolved: true, terminalTop1Match: true, unsafeShellOutcome: false },
            ],
          },
          policy: POLICY,
        },
      }),
      activeModelRoute: { alias: "orvlet-local", modelId: "qwen3-32b-q4", endpoint: "http://127.0.0.1:11434/v1", revision: 0 },
    },
    1,
  );

  const turns = [
    buildPromptTurnSnapshot("t1", [{ kind: "system", tokens: ["a", "b"] }]),
    buildPromptTurnSnapshot("t2", [{ kind: "system", tokens: ["a", "CHANGED"] }]),
  ];
  const pendingReclaim = submitComposerDraft(
    createComposerReclaimState({ text: "Reclaim over RPC", attachments: [] }),
    "turn-9",
    1_000,
  );

  await withMounted(
    wrapHeaderProviders(
      <WorkspaceHeader
        {...buildWorkspaceHeaderProps({
          councilSlot: (
            <WorkspaceCouncilHeaderSlot
              workspace={localScope}
              runtimeClient={runtimeClient}
              promptTurns={turns}
              initialTrajectoryStore={buildTrajectoryFixture()}
              initialReclaimState={pendingReclaim}
              tableData={{ headers: ["Lane", "Verdict"], rows: [["coding", "green"]] }}
              egressInput={{ sessionId: "s1", sessionStartedAtMs: 100, auditLoggingActive: true, workOfflineEnforced: true, records: [] }}
              tokenSamples={[{ sessionId: "s1", uncachedInputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0 }]}
              activeSessionId="s1"
              rateCards={DEFAULT_CLOUD_REFERENCE_RATE_CARDS}
              activeConcurrencyLanes={1}
              powerSource="ac"
              nowMs={() => 2_000}
            />
          ),
        })}
      />,
    ),
    async ({ container, byTestId, queryTestId, rerender }) => {
      assert.ok(byTestId(TID_WORKSPACE_HEADER));
      assert.ok(byTestId("workspace-header-council-slot"));
      assert.ok(byTestId("workspace-council-header-slot"));
      assert.equal(mock.activeListenerCount(), 1);
      assert.equal(mock.requests[0]?.method, COUNCIL_RPC_METHODS.getWorkspaceSnapshot);

      // Initial hydration from council.getWorkspaceSnapshot
      const headerBadges = byTestId("workspace-council-header-badges");
      assert.equal(headerBadges.querySelector('[data-testid="power-fleet-status-pill"]')?.getAttribute("data-power-mode"), "active");
      assert.equal(headerBadges.querySelector('[data-testid="terminal-fidelity-badge"]')?.getAttribute("data-fidelity-badge"), "terminal_safe");
      assert.equal(queryTestId("workspace-council-drawer-panel"), null);

      // Open WorkbenchCouncilDrawer and verify initial hydrated model route + tabs + zero <select>
      const toggle = byTestId<HTMLButtonElement>("workspace-council-drawer-toggle");
      await act(async () => { toggle.click(); });
      assert.ok(byTestId("workspace-council-drawer-panel"));
      assert.equal(byTestId("workbench-council-active-model").textContent, "qwen3-32b-q4");
      assert.equal(container.querySelectorAll("select").length, 0);

      // Push live council.snapshotChanged notification -> updates BOTH header strip pills and open drawer reactively!
      await act(async () => {
        mock.pushNotification(
          localScope,
          {
            lastPowerDecision: evaluatePowerBudget(
              { powerSource: "battery", batteryPercent: 40, thermalState: "fair", profile: "performance" },
              createInitialPowerGovernorState(),
            ),
            lastTerminalFidelity: buildWorkbenchTerminalFidelitySnapshot({
              modelId: "moe-280b-q2_4",
              autonomousShellMode: true,
              classificationInput: { checkpointSha256: ALT_CHECKPOINT_SHA, effectiveBitsPerWeight: 2.4, policy: POLICY },
            }),
            activeModelRoute: { alias: "orvlet-local", modelId: "moe-280b-q2_4", endpoint: "http://127.0.0.1:11434/v1", revision: 1 },
          },
          2,
        );
      });

      assert.equal(headerBadges.querySelector('[data-testid="power-fleet-status-pill"]')?.getAttribute("data-power-mode"), "downshifted");
      assert.equal(headerBadges.querySelector('[data-testid="terminal-fidelity-badge"]')?.getAttribute("data-fidelity-badge"), "unsafe_for_autonomous_shell");
      assert.equal(headerBadges.querySelector('[data-testid="terminal-fidelity-badge"]')?.getAttribute("data-admission"), "block");
      assert.equal(headerBadges.querySelector('[data-testid="terminal-fidelity-badge"]')?.getAttribute("role"), "alert");
      assert.equal(byTestId("workbench-council-active-model").textContent, "moe-280b-q2_4");

      // Stale revision push (rev 1 < 2) must be ignored
      await act(async () => {
        mock.pushNotification(
          localScope,
          { activeModelRoute: { alias: "orvlet-local", modelId: "stale-model", endpoint: "http://127.0.0.1:11434/v1", revision: 0 } },
          1,
        );
      });
      assert.equal(byTestId("workbench-council-active-model").textContent, "moe-280b-q2_4");

      // Cross-workspace notification for remoteScope must NOT mutate localScope UI
      await act(async () => {
        mock.pushNotification(
          remoteScope,
          {
            lastPowerDecision: evaluatePowerBudget(
              { powerSource: "battery", batteryPercent: 12, thermalState: "critical", profile: "balanced" },
              createInitialPowerGovernorState(),
            ),
            activeModelRoute: { alias: "orvlet-local", modelId: "remote-only-model", endpoint: "http://127.0.0.1:11434/v1", revision: 1 },
          },
          5,
        );
      });
      assert.equal(byTestId("workbench-council-active-model").textContent, "moe-280b-q2_4");
      assert.equal(headerBadges.querySelector('[data-testid="power-fleet-status-pill"]')?.getAttribute("data-power-mode"), "downshifted");

      // Switch to Composer controls tab and verify #3402 Esc-to-reclaim does NOT close drawer
      await act(async () => { byTestId<HTMLButtonElement>("workbench-tab-composer-controls").click(); });
      await act(async () => {
        byTestId<HTMLTextAreaElement>("composer-draft-textarea").dispatchEvent(
          new testDom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      assert.equal(byTestId<HTMLTextAreaElement>("composer-draft-textarea").value, "Reclaim over RPC");
      assert.ok(byTestId("workspace-council-drawer-panel"));

      // Escape on tablist closes drawer and restores focus to toggle
      await act(async () => {
        byTestId("workbench-council-tablist").dispatchEvent(
          new testDom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      assert.equal(queryTestId("workspace-council-drawer-panel"), null);
      assert.equal(testDom.window.document.activeElement, toggle);

      // Switching workspace to remoteScope hydrates remoteScope's isolated snapshot over RPC
      await rerender(
        wrapHeaderProviders(
          <WorkspaceHeader
            {...buildWorkspaceHeaderProps({
              workspaceIdentity: remoteScope.workspaceIdentity,
              councilSlot: (
                <WorkspaceCouncilHeaderSlot
                  workspace={remoteScope}
                  runtimeClient={runtimeClient}
                  activeConcurrencyLanes={0}
                />
              ),
            })}
          />,
        ),
      );
      assert.equal(byTestId("workspace-council-header-slot").getAttribute("data-workspace-key"), remoteScope.workspaceIdentity);
      assert.equal(
        byTestId("workspace-council-header-badges").querySelector('[data-testid="power-fleet-status-pill"]')?.getAttribute("data-power-mode"),
        "paused",
      );
    },
  );

  // Unmounting detached transport subscription cleanly -> zero listener leaks
  assert.equal(mock.activeListenerCount(), 0);
  client.dispose();
  assert.equal(client.isDisposed(), true);
});

test("WorkspaceShellLayout mounts optional councilSlot cleanly and CouncilRuntimeClient respects package boundaries", async () => {
  const shellPath = resolve(import.meta.dirname, "../src/app-shell/WorkspaceShellLayout.tsx");
  const clientPath = resolve(import.meta.dirname, "../../client/src/councilRuntimeClient.ts");

  const shellSource = await readFile(shellPath, "utf8");
  assert.match(shellSource, /councilSlot\?: ReactNode/u);
  assert.match(shellSource, /<WorkspaceHeader[\s\S]*councilSlot=\{councilSlot\}/u);

  const clientSource = await readFile(clientPath, "utf8");
  const clientCode = clientSource.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu, "");
  assert.equal(/@orvlet\/(?:services|server)/u.test(clientCode), false, "CouncilRuntimeClient must not import @orvlet/services or @orvlet/server");
});
