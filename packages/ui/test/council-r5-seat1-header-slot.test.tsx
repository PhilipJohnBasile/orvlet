// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure-CPU React 19 + JSDOM tests for Round 5 Seat 1 WorkspaceCouncilHeaderSlot & WorkspaceHeader wiring.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test, { after } from "node:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Emitter } from "@orvlet/rpc";
import type { IServiceAccessor } from "@orvlet/services";
import { TID_WORKSPACE_HEADER, type GitRepositorySummary } from "@orvlet/shared";
import { buildPromptTurnSnapshot } from "@orvlet/shared/workbench/prompt-cache-inspector";
import { appendTrajectoryCheckpoint, createTrajectoryStore } from "@orvlet/shared/workbench/trajectory-time-travel";
import { DEFAULT_CLOUD_REFERENCE_RATE_CARDS } from "@orvlet/shared/workbench/zero-egress-and-savings";
import { createComposerReclaimState, submitComposerDraft, type ChatTableFormat } from "@orvlet/shared/workbench/composer-reclaim-and-scoping";
import { createInitialPowerGovernorState, evaluatePowerBudget } from "@orvlet/shared/workbench/power-budget-governor";
import { planFleetConcurrencyCapacity } from "@orvlet/shared/wave-a/fleet-capacity-and-effort-router";
import { resolveWorkspaceKey } from "@orvlet/shared/workspace-key";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { WorkspaceHeader } from "../src/WorkspaceHeader.js";
import { HeaderMoreEntriesContext } from "../src/WorkspaceHeaderSections/headerMoreEntriesContext.js";
import type { WorkspaceHeaderMenuEntry } from "../src/WorkspaceHeaderSections/WorkspaceToolsMenu.js";
import {
  WorkspaceCouncilHeaderSlot,
  buildWorkbenchTerminalFidelitySnapshot,
  type WorkbenchCouncilRuntimeClient,
  type WorkbenchHubSnapshotView,
  type WorkbenchWorkspaceScope,
} from "../src/workbench-council/index.js";

after(() => testDom.window.close());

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

const CHECKPOINT_SHA = "a".repeat(64);
const SUITE_SHA = "b".repeat(64);
const POLICY = { suiteSha256: SUITE_SHA, minCases: 2, minCodingSolveRate: 0.75, minTerminalTop1Rate: 0.75 };

function createMockRuntimeClient() {
  const snapshots = new Map<string, WorkbenchHubSnapshotView>();
  const listeners = new Map<string, Set<(snap: WorkbenchHubSnapshotView) => void>>();
  const emptySnapshot = (scope: WorkbenchWorkspaceScope): WorkbenchHubSnapshotView => ({
    workspaceKey: resolveWorkspaceKey(scope),
    revision: 0,
    powerAndFleet: { lastPowerDecision: null, lastFleetPlan: null, lastTerminalFidelity: null, activeModelRoute: null },
  });
  const client: WorkbenchCouncilRuntimeClient = {
    async getWorkspaceSnapshot(scope) { return snapshots.get(resolveWorkspaceKey(scope)) ?? emptySnapshot(scope); },
    subscribe(scope, listener) {
      const key = resolveWorkspaceKey(scope);
      let bucket = listeners.get(key);
      if (!bucket) { bucket = new Set(); listeners.set(key, bucket); }
      bucket.add(listener);
      return () => { bucket?.delete(listener); };
    },
  };
  function push(scope: WorkbenchWorkspaceScope, patch: Partial<WorkbenchHubSnapshotView["powerAndFleet"]>, revision?: number) {
    const key = resolveWorkspaceKey(scope);
    const prev = snapshots.get(key) ?? emptySnapshot(scope);
    const next: WorkbenchHubSnapshotView = {
      workspaceKey: key,
      revision: revision ?? prev.revision + 1,
      powerAndFleet: { ...prev.powerAndFleet, ...patch },
    };
    snapshots.set(key, next);
    for (const listener of listeners.get(key) ?? []) listener(next);
    return next;
  }
  return { client, push };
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
      after: { atMs: 3_601_000, logicalCacheBytes: 1_000_000 + Math.round(1.5 * gib), physicalSsdBytes: 1_000_000 + Math.round(physicalGiB * gib) },
      nowMs: 3_602_000,
      maxSampleAgeMs: 4_000_000,
      maxWriteGiBPerHour: 10,
      maxWriteAmplification: 3,
    },
  });
}

function buildTrajectoryFixture() {
  const store = createTrajectoryStore("main", "Main run", 100);
  return appendTrajectoryCheckpoint(store, {
    branchId: "main", turnId: "t1", createdAtMs: 200,
    promptSummary: "Inspect cache", assistantSummary: "Ready",
    toolCalls: [{ id: "c1", name: "read_file", argsHash: "h1", status: "ok", durationMs: 12 }],
    filePatches: [], promptTokens: 300, completionTokens: 80, latencyMs: 140, outcome: "pass",
  });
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
    settingService: {
      getAll: async () => ({}),
      get: async () => undefined,
      onDidChange: noopEvent,
    },
    orvletTaskService: {
      listTasks: async () => ({ items: [], total: 0, hasMore: false }),
      onDidChangeTasks: noopEvent,
    },
    orvletAgentService: {
      onEvent: noopEvent,
    },
    gitService: {
      getSummary: async () => ({ isRepository: false, branchName: null, headRefType: "branch" }),
    },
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

function buildWorkspaceHeaderProps(overrides?: { councilSlot?: React.ReactNode; variant?: "draft" | "task"; workspaceAbsPath?: string; workspaceIdentity?: string }) {
  return {
    variant: overrides?.variant ?? "draft",
    councilSlot: overrides?.councilSlot,
    workspaceAbsPath: overrides?.workspaceAbsPath ?? "/Users/dev/orvlet",
    workspaceIdentity: overrides?.workspaceIdentity,
    projectName: "Orvlet",
    activeTaskTitle: "Round 5 header test",
    activeTaskId: overrides?.variant === "task" ? "task-1" : null,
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

test("WorkspaceCouncilHeaderSlot renders compact pills, toggles WorkbenchCouncilDrawer across all 4 tabs, preserves Esc-to-reclaim, and restores focus on Escape close", async () => {
  const { client, push } = createMockRuntimeClient();
  const localScope: WorkbenchWorkspaceScope = { workspacePath: "/Users/dev/orvlet" };
  const openTransitions: boolean[] = [];
  const copied: Array<{ format: ChatTableFormat; text: string }> = [];

  const turns = [
    buildPromptTurnSnapshot("t1", [{ kind: "system", tokens: ["a", "b"] }]),
    buildPromptTurnSnapshot("t2", [{ kind: "system", tokens: ["a", "CHANGED"] }]),
  ];
  const pendingReclaim = submitComposerDraft(
    createComposerReclaimState({ text: "Restore pending prompt", attachments: [] }),
    "turn-88",
    1_000,
  );

  await withMounted(
    <WorkspaceCouncilHeaderSlot
      workspace={localScope}
      runtimeClient={client}
      promptTurns={turns}
      initialTrajectoryStore={buildTrajectoryFixture()}
      initialReclaimState={pendingReclaim}
      tableData={{ headers: ["Lane", "Status"], rows: [["coding", "green"]] }}
      egressInput={{ sessionId: "s1", sessionStartedAtMs: 100, auditLoggingActive: true, workOfflineEnforced: true, records: [] }}
      tokenSamples={[{ sessionId: "s1", uncachedInputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0 }]}
      activeSessionId="s1"
      rateCards={DEFAULT_CLOUD_REFERENCE_RATE_CARDS}
      activeConcurrencyLanes={1}
      powerSource="ac"
      onCopyTable={(payload) => { copied.push(payload); }}
      onOpenChange={(open) => { openTransitions.push(open); }}
      nowMs={() => 2_000}
    />,
    async ({ container, byTestId, queryTestId }) => {
      // Closed by default: header strip + badges + toggle visible, drawer panel unmounted
      assert.ok(byTestId("workspace-council-header-slot"));
      assert.ok(byTestId("power-fleet-status-pill"));
      assert.ok(byTestId("terminal-fidelity-badge"));
      assert.equal(queryTestId("workspace-council-drawer-panel"), null);

      const toggle = byTestId<HTMLButtonElement>("workspace-council-drawer-toggle");
      assert.equal(toggle.getAttribute("aria-expanded"), "false");
      assert.equal(toggle.getAttribute("aria-label"), "Open workbench council drawer");

      // Live runtime push updates strip pills while drawer stays closed
      const acDecision = evaluatePowerBudget(
        { powerSource: "ac", batteryPercent: 100, thermalState: "nominal", profile: "performance" },
        createInitialPowerGovernorState(),
      );
      await act(async () => {
        push(localScope, {
          lastPowerDecision: acDecision,
          lastFleetPlan: buildFleetPlan(2.0),
          lastTerminalFidelity: buildWorkbenchTerminalFidelitySnapshot({
            modelId: "moe-280b-q2_4",
            autonomousShellMode: true,
            classificationInput: { checkpointSha256: CHECKPOINT_SHA, effectiveBitsPerWeight: 2.4, policy: POLICY },
          }),
          activeModelRoute: { alias: "local", modelId: "moe-280b-q2_4", endpoint: "http://127.0.0.1:11434/v1", revision: 1 },
        });
      });

      const headerBadges = byTestId("workspace-council-header-badges");
      assert.equal(headerBadges.querySelector('[data-testid="power-fleet-status-pill"]')?.getAttribute("data-power-mode"), "active");
      assert.equal(headerBadges.querySelector('[data-testid="terminal-fidelity-badge"]')?.getAttribute("role"), "alert");
      assert.equal(headerBadges.querySelector('[data-testid="terminal-fidelity-badge"]')?.getAttribute("data-admission"), "block");

      // Click toggle -> opens WorkbenchCouncilDrawer
      await act(async () => { toggle.click(); });
      const panel = byTestId("workspace-council-drawer-panel");
      assert.equal(toggle.getAttribute("aria-expanded"), "true");
      assert.equal(toggle.getAttribute("aria-controls"), panel.id);
      assert.ok(byTestId("workbench-council-drawer"));
      assert.ok(byTestId("prompt-cache-inspector-panel"));
      assert.equal(container.querySelectorAll("select").length, 0);

      // Navigate tabs via keyboard and verify all 4 panels mount
      await act(async () => { byTestId<HTMLButtonElement>("workbench-tab-trajectory").click(); });
      assert.ok(byTestId("trajectory-time-travel-panel"));

      await act(async () => { byTestId<HTMLButtonElement>("workbench-tab-egress-savings").click(); });
      assert.ok(byTestId("zero-egress-savings-header"));
      assert.equal(byTestId("zero-egress-state-label").textContent, "Verified Zero Egress");

      await act(async () => { byTestId<HTMLButtonElement>("workbench-tab-composer-controls").click(); });
      assert.ok(byTestId("composer-reclaim-table-controls"));

      // Pressing Escape inside composer textarea triggers #3402 Esc-to-reclaim and MUST NOT close drawer
      await act(async () => {
        byTestId<HTMLTextAreaElement>("composer-draft-textarea").dispatchEvent(
          new testDom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      assert.equal(byTestId<HTMLTextAreaElement>("composer-draft-textarea").value, "Restore pending prompt");
      assert.ok(byTestId("workspace-council-drawer-panel"), "Esc-to-reclaim must keep drawer open");

      // Table copy control works inside open drawer
      await act(async () => { byTestId<HTMLButtonElement>("chat-table-copy-csv").click(); });
      assert.equal(copied.length, 1);
      assert.equal(copied[0]?.format, "csv");

      // Pressing Escape on tablist (not consumed by inner reclaim handler) closes drawer and restores focus to toggle
      await act(async () => {
        byTestId("workbench-council-tablist").dispatchEvent(
          new testDom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      assert.equal(queryTestId("workspace-council-drawer-panel"), null);
      assert.equal(toggle.getAttribute("aria-expanded"), "false");
      assert.equal(testDom.window.document.activeElement, toggle);
      assert.deepEqual(openTransitions, [true, false]);

      const bar = toggle.closest<HTMLElement>('[data-testid="workspace-council-header-slot"]')!;
      bar.dataset.windowBar = "true";
      const more = testDom.window.document.createElement("button");
      more.dataset.windowBarCouncilAccess = "true";
      more.getBoundingClientRect = () => ({ width: 32, height: 32 }) as DOMRect;
      bar.append(more);
      await act(async () => toggle.click());
      toggle.parentElement!.hidden = true;
      await act(async () => {
        const tabs = byTestId("workbench-council-tablist");
        tabs.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      assert.ok(testDom.window.document.activeElement === more, "focus returns to the visible entry point");
    },
  );
});

test("WorkspaceHeader mounts WorkspaceCouncilHeaderSlot via optional councilSlot and keeps 100% backward compatibility when omitted", async () => {
  const { client, push } = createMockRuntimeClient();
  const localScope: WorkbenchWorkspaceScope = { workspacePath: "/Users/dev/orvlet" };
  const remoteScope: WorkbenchWorkspaceScope = { workspacePath: "/Users/dev/orvlet", workspaceIdentity: "remote:ssh:studio:/Users/dev/orvlet" };

  // 1. Omitting councilSlot renders WorkspaceHeader with zero regressions and no council slot wrapper
  await withMounted(
    wrapHeaderProviders(<WorkspaceHeader {...buildWorkspaceHeaderProps()} />),
    async ({ byTestId, queryTestId, rerender }) => {
      assert.ok(byTestId(TID_WORKSPACE_HEADER));
      assert.equal(queryTestId("workspace-header-council-slot"), null);
      assert.equal(queryTestId("workspace-council-header-slot"), null);

      // 2. Mounting WorkspaceCouncilHeaderSlot inside WorkspaceHeader works cleanly
      await rerender(
        wrapHeaderProviders(
          <WorkspaceHeader
            {...buildWorkspaceHeaderProps({
              councilSlot: (
                <WorkspaceCouncilHeaderSlot
                  workspace={localScope}
                  runtimeClient={client}
                  activeConcurrencyLanes={2}
                  powerSource="ac"
                />
              ),
            })}
          />,
        ),
      );

      assert.ok(byTestId(TID_WORKSPACE_HEADER));
      assert.ok(byTestId("workspace-header-council-slot"));
      assert.ok(byTestId("workspace-council-header-slot"));

      await act(async () => {
        push(localScope, {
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
        });
      });

      const badges = byTestId("workspace-council-header-badges");
      assert.equal(badges.querySelector('[data-testid="terminal-fidelity-badge"]')?.getAttribute("data-fidelity-badge"), "terminal_safe");
      assert.equal(badges.querySelector('[data-testid="power-fleet-status-pill"]')?.getAttribute("data-power-mode"), "active");

      // Open drawer inside WorkspaceHeader, switch tab, then close via Close button
      await act(async () => { byTestId<HTMLButtonElement>("workspace-council-drawer-toggle").click(); });
      assert.ok(byTestId("workspace-council-drawer-panel"));
      assert.ok(byTestId("workbench-council-drawer"));
      await act(async () => { byTestId<HTMLButtonElement>("workbench-tab-egress-savings").click(); });
      assert.equal(byTestId("workbench-tab-egress-savings").getAttribute("aria-selected"), "true");

      // Switching workspace to remote identity isolates slot state
      await rerender(
        wrapHeaderProviders(
          <WorkspaceHeader
            {...buildWorkspaceHeaderProps({
              workspaceIdentity: remoteScope.workspaceIdentity,
              councilSlot: (
                <WorkspaceCouncilHeaderSlot
                  workspace={remoteScope}
                  runtimeClient={client}
                  activeConcurrencyLanes={0}
                />
              ),
            })}
          />,
        ),
      );
      assert.equal(byTestId("workspace-council-header-slot").getAttribute("data-workspace-key"), "remote:ssh:studio:/Users/dev/orvlet");
      assert.equal(queryTestId("workspace-council-drawer-panel"), null);
      assert.equal(
        byTestId("workspace-council-header-badges").querySelector('[data-testid="terminal-fidelity-badge"]')?.getAttribute("data-fidelity-badge"),
        "unassessed",
      );

      // Switching back to local restores open drawer and active tab, then Close button closes cleanly
      await rerender(
        wrapHeaderProviders(
          <WorkspaceHeader
            {...buildWorkspaceHeaderProps({
              councilSlot: (
                <WorkspaceCouncilHeaderSlot
                  workspace={localScope}
                  runtimeClient={client}
                  activeConcurrencyLanes={2}
                  powerSource="ac"
                />
              ),
            })}
          />,
        ),
      );
      assert.ok(byTestId("workspace-council-drawer-panel"));
      assert.equal(byTestId("workbench-tab-egress-savings").getAttribute("aria-selected"), "true");
      await act(async () => { byTestId<HTMLButtonElement>("workbench-council-close").click(); });
      assert.equal(queryTestId("workspace-council-drawer-panel"), null);
    },
  );
});

// DESIGN.md "Window bar fit": in a narrow window bar the Council toggle gives way after the status pills
// (data-window-bar-collapse order 3) and the drawer stays one click away in the bar's labeled More menu.
test("the Council toggle can give way in a narrow bar while More keeps the drawer one click away", async () => {
  const { client } = createMockRuntimeClient();
  const registered = new Map<string, WorkspaceHeaderMenuEntry[]>();
  const register = (source: string, entries: WorkspaceHeaderMenuEntry[]) => {
    if (entries.length === 0) registered.delete(source);
    else registered.set(source, entries);
  };
  // Another header control's entries stay when the Council registers its own (keyed registration).
  register("area-placement", [{ id: "move-left", label: "Move Chat area left", icon: (() => null) as never, onSelect: () => {} }]);
  await withMounted(
    <HeaderMoreEntriesContext.Provider value={register}>
      <WorkspaceCouncilHeaderSlot workspace={{ workspacePath: "/Users/dev/orvlet" }} runtimeClient={client} />
    </HeaderMoreEntriesContext.Provider>,
    async ({ byTestId, queryTestId }) => {
      const toggle = byTestId("workspace-council-drawer-toggle");
      assert.equal(toggle.parentElement?.getAttribute("data-window-bar-collapse"), "3");
      assert.ok(registered.has("area-placement"), "other More entries are kept");
      const entry = registered.get("workbench-council")?.[0];
      assert.ok(entry, "the drawer is listed in More");
      assert.equal(entry.label, "Workbench council");
      assert.equal(entry.active, false);
      // Hiding the toggle (as useWindowBarFit does) leaves the drawer reachable from More.
      toggle.parentElement!.hidden = true;
      await act(async () => entry.onSelect());
      assert.ok(byTestId("workspace-council-drawer-panel"), "More opens the drawer");
      assert.equal(registered.get("workbench-council")?.[0]?.active, true);
      await act(async () => registered.get("workbench-council")![0]!.onSelect());
      assert.equal(queryTestId("workspace-council-drawer-panel"), null, "More closes it again");
    },
  );
  assert.equal(registered.has("workbench-council"), false, "unmounting removes the More entry");
  assert.ok(registered.has("area-placement"));
});

test("WorkspaceCouncilHeaderSlot and WorkspaceHeader enforce DESIGN.md semantic tokens, zero native <select>, and zero @orvlet/services or @orvlet/server imports", async () => {
  const slotPath = resolve(import.meta.dirname, "../src/workbench-council/WorkspaceCouncilHeaderSlot.tsx");
  const headerPath = resolve(import.meta.dirname, "../src/WorkspaceHeader.tsx");

  const slotSource = await readFile(slotPath, "utf8");
  const slotCode = slotSource.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu, "");
  assert.equal(/#[0-9a-fA-F]{3,8}\b/u.test(slotCode), false, "WorkspaceCouncilHeaderSlot must not hardcode hex colors");
  assert.equal(/\b(?:rgb|rgba|hsl|hsla)\s*\(/u.test(slotCode), false, "WorkspaceCouncilHeaderSlot must not hardcode rgb/hsl colors");
  assert.equal(/<select\b/iu.test(slotCode), false, "WorkspaceCouncilHeaderSlot must not render native <select>");
  assert.equal(/@orvlet\/(?:services|server)/u.test(slotCode), false, "WorkspaceCouncilHeaderSlot must not import @orvlet/services or @orvlet/server");
  assert.equal(/\btext-(?:xs|sm|base|lg|xl)\b/u.test(slotCode), false, "WorkspaceCouncilHeaderSlot must use text-ui-* tokens only");

  const headerSource = await readFile(headerPath, "utf8");
  const headerCode = headerSource.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu, "");
  assert.equal(/@orvlet\/(?:services|server)/u.test(headerCode), false, "WorkspaceHeader must not import @orvlet/services or @orvlet/server");
});
