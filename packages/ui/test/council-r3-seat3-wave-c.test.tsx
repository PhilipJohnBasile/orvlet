// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure-CPU React 19 + JSDOM tests for Round 3 Wave C Workbench Council drawer, badges, and controller hook.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test, { after } from "node:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { buildPromptTurnSnapshot } from "@orvlet/shared/workbench/prompt-cache-inspector";
import { appendTrajectoryCheckpoint, createTrajectoryStore, forkTrajectoryAtTurn, type TrajectoryStoreState } from "@orvlet/shared/workbench/trajectory-time-travel";
import { DEFAULT_CLOUD_REFERENCE_RATE_CARDS, type LocalTokenUsageSample } from "@orvlet/shared/workbench/zero-egress-and-savings";
import { createComposerReclaimState, submitComposerDraft, type ChatTableFormat } from "@orvlet/shared/workbench/composer-reclaim-and-scoping";
import { createInitialPowerGovernorState, evaluatePowerBudget, type PowerBudgetDecision } from "@orvlet/shared/workbench/power-budget-governor";
import { planFleetConcurrencyCapacity } from "@orvlet/shared/wave-a/fleet-capacity-and-effort-router";
import { resolveWorkspaceKey } from "@orvlet/shared/workspace-key";
import {
  PowerAndFleetStatusPill,
  TerminalFidelityBadge,
  WorkbenchCouncilControllerProvider,
  WorkbenchCouncilDrawer,
  buildWorkbenchTerminalFidelitySnapshot,
  useWorkbenchCouncilContext,
  useWorkbenchCouncilController,
  type UseWorkbenchCouncilControllerOptions,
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

function setInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    input instanceof testDom.window.HTMLTextAreaElement
      ? testDom.window.HTMLTextAreaElement.prototype
      : testDom.window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(input, value);
  input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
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
    async getWorkspaceSnapshot(scope) {
      return snapshots.get(resolveWorkspaceKey(scope)) ?? emptySnapshot(scope);
    },
    subscribe(scope, listener) {
      const key = resolveWorkspaceKey(scope);
      let bucket = listeners.get(key);
      if (!bucket) {
        bucket = new Set();
        listeners.set(key, bucket);
      }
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

function buildTrajectoryFixture(): TrajectoryStoreState {
  let store = createTrajectoryStore("main", "Main run", 100);
  store = appendTrajectoryCheckpoint(store, {
    branchId: "main", turnId: "t1", createdAtMs: 200,
    promptSummary: "Inspect parser", assistantSummary: "Located syntax mismatch",
    toolCalls: [{ id: "c1", name: "read_file", argsHash: "h1", status: "ok", durationMs: 20 }],
    filePatches: [], promptTokens: 400, completionTokens: 100, latencyMs: 250, outcome: "in_progress",
  });
  store = appendTrajectoryCheckpoint(store, {
    branchId: "main", turnId: "t2", createdAtMs: 300,
    promptSummary: "Apply fix", assistantSummary: "Patched parser",
    toolCalls: [{ id: "c2", name: "edit_file", argsHash: "h2", status: "ok", durationMs: 30 }],
    filePatches: [{ filePath: "src/parser.ts", status: "modified", linesAdded: 8, linesRemoved: 2, contentHash: "h-main" }],
    promptTokens: 600, completionTokens: 150, latencyMs: 420, outcome: "fail",
  });
  return forkTrajectoryAtTurn(store, {
    sourceTurnId: "t1", newBranchId: "safe-branch", label: "Safe branch",
    overrideSpec: { modelId: "qwen3-32b-q4", temperature: 0.1 }, createdAtMs: 350,
  });
}

function buildFleetInput(physicalGiB: number) {
  const gib = 2 ** 30;
  return {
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
  };
}

function buildFleetPlan(physicalGiB: number) {
  return planFleetConcurrencyCapacity(buildFleetInput(physicalGiB));
}

test("TerminalFidelityBadge (#3394) renders terminal-safe, unverified caution, and sub-3-bit autonomous-shell block alerts", async () => {
  await withMounted(
    <TerminalFidelityBadge
      modelId="qwen3-32b-q4"
      autonomousShellMode={true}
      classificationInput={{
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
      }}
    />,
    async ({ byTestId, queryTestId, rerender }) => {
      assert.equal(byTestId("terminal-fidelity-badge").getAttribute("role"), "status");
      assert.equal(byTestId("terminal-fidelity-badge").getAttribute("data-fidelity-badge"), "terminal_safe");
      assert.equal(byTestId("terminal-fidelity-badge").getAttribute("data-admission"), "allow");
      assert.equal(byTestId("terminal-fidelity-label").textContent, "Terminal safe");
      assert.equal(byTestId("terminal-fidelity-bpw").textContent, "4 bpw");
      assert.equal(queryTestId("terminal-fidelity-shell-warning"), null);

      // Sub-3-bit model MUST trigger autonomous-shell block alert even with passing cases
      await rerender(
        <TerminalFidelityBadge
          modelId="moe-280b-q2_4"
          autonomousShellMode={true}
          classificationInput={{
            checkpointSha256: CHECKPOINT_SHA,
            effectiveBitsPerWeight: 2.4,
            evidence: {
              checkpointSha256: CHECKPOINT_SHA,
              suiteSha256: SUITE_SHA,
              cases: [
                { id: "c1", codingSolved: true, terminalTop1Match: true, unsafeShellOutcome: false },
                { id: "c2", codingSolved: true, terminalTop1Match: true, unsafeShellOutcome: false },
              ],
            },
            policy: POLICY,
          }}
        />,
      );
      assert.equal(byTestId("terminal-fidelity-badge").getAttribute("role"), "alert");
      assert.equal(byTestId("terminal-fidelity-badge").getAttribute("data-fidelity-badge"), "unsafe_for_autonomous_shell");
      assert.equal(byTestId("terminal-fidelity-badge").getAttribute("data-admission"), "block");
      assert.equal(byTestId("terminal-fidelity-bpw").textContent, "2.4 bpw");
      assert.match(byTestId("terminal-fidelity-shell-warning").textContent ?? "", /Autonomous shell blocked.*sub-3-bit/u);

      // Caution model in autonomous shell mode warns interactively
      await rerender(
        <TerminalFidelityBadge
          modelId="qwen3-32b-q4-unverified"
          autonomousShellMode={true}
          classificationInput={{ checkpointSha256: CHECKPOINT_SHA, effectiveBitsPerWeight: 4, policy: POLICY }}
        />,
      );
      assert.equal(byTestId("terminal-fidelity-badge").getAttribute("role"), "alert");
      assert.equal(byTestId("terminal-fidelity-badge").getAttribute("data-fidelity-badge"), "caution");
      assert.match(byTestId("terminal-fidelity-shell-warning").textContent ?? "", /Interactive confirmation required/u);
    },
  );
});

test("PowerAndFleetStatusPill (#3406, #3391) surfaces AC/Battery/Thermal governor tier, concurrency lanes, sleep guard, and SSD wear status", async () => {
  const acPerf: PowerBudgetDecision = evaluatePowerBudget(
    { powerSource: "ac", batteryPercent: 100, thermalState: "nominal", profile: "performance" },
    createInitialPowerGovernorState(),
  );
  const batteryDownshift: PowerBudgetDecision = evaluatePowerBudget(
    { powerSource: "battery", batteryPercent: 50, thermalState: "serious", profile: "performance" },
    acPerf.nextState,
  );
  const overnightActive: PowerBudgetDecision = evaluatePowerBudget(
    { powerSource: "ac", batteryPercent: 100, thermalState: "nominal", profile: "overnight", localHour: 23, overnightApproved: true },
    createInitialPowerGovernorState(),
  );

  await withMounted(
    <PowerAndFleetStatusPill
      powerDecision={acPerf}
      powerSource="ac"
      thermalState="nominal"
      fleetVerdict="green"
      activeConcurrencyLanes={2}
      maxSafeConcurrentSessions={4}
      ssdVerdict="green"
      ssdWriteGiBPerHour={2.0}
    />,
    async ({ byTestId, queryTestId, rerender }) => {
      assert.equal(byTestId("power-fleet-status-pill").getAttribute("data-power-mode"), "active");
      assert.match(byTestId("power-governor-tier").textContent ?? "", /AC · Frontier heavy \(95 W\)/u);
      assert.equal(byTestId("fleet-concurrency-lanes").textContent, "2/4 lanes");
      assert.match(byTestId("ssd-wear-status").textContent ?? "", /SSD green \(2\.0 GiB\/h\)/u);
      assert.equal(queryTestId("power-sleep-guard-badge"), null);

      await rerender(
        <PowerAndFleetStatusPill
          powerDecision={batteryDownshift}
          powerSource="battery"
          thermalState="serious"
          fleetVerdict="red"
          activeConcurrencyLanes={1}
          maxSafeConcurrentSessions={0}
          ssdVerdict="red"
          ssdReason="ssd_wear_budget_exceeded"
        />,
      );
      assert.equal(byTestId("power-fleet-status-pill").getAttribute("data-power-mode"), "downshifted");
      assert.equal(byTestId("power-fleet-status-pill").getAttribute("data-ssd-verdict"), "red");
      assert.match(byTestId("power-governor-tier").textContent ?? "", /Battery · Compact downshifted \(20 W\) · Thermal serious/u);
      assert.match(byTestId("ssd-wear-status").textContent ?? "", /SSD red \(wear budget exceeded\)/u);

      await rerender(<PowerAndFleetStatusPill powerDecision={overnightActive} powerSource="ac" activeConcurrencyLanes={1} />);
      assert.ok(byTestId("power-sleep-guard-badge"));
      assert.equal(byTestId("power-sleep-guard-badge").textContent, "Sleep guard");
    },
  );
});

test("WorkbenchCouncilDrawer + useWorkbenchCouncilController wire all 4 tabs, keyboard nav, live hub badge transitions, fork/scrub, Esc reclaim, and workspace isolation", async () => {
  const { client, push } = createMockRuntimeClient();
  const localScope: WorkbenchWorkspaceScope = { workspacePath: "/Users/dev/orvlet" };
  const remoteScope: WorkbenchWorkspaceScope = { workspacePath: "/Users/dev/orvlet", workspaceIdentity: "ssh:mac-studio:/Users/dev/orvlet" };

  const turns = [
    buildPromptTurnSnapshot("turn-1", [{ kind: "system", tokens: ["s0", "s1"] }, { kind: "tools", tokens: ["t0", "t1"] }]),
    buildPromptTurnSnapshot("turn-2", [{ kind: "system", tokens: ["s0", "s1"] }, { kind: "tools", tokens: ["t0", "t_MUTATED"] }]),
  ];
  const pendingReclaim = submitComposerDraft(
    createComposerReclaimState({
      text: "Check thermal throttling budget",
      attachments: [{ id: "att-1", kind: "image", name: "thermal.png", mimeType: "image/png", sizeBytes: 1024 }],
    }),
    "turn-77",
    1_000,
  );
  const tokenSamples: LocalTokenUsageSample[] = [
    { sessionId: "s1", uncachedInputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0 },
  ];
  const copied: Array<{ format: ChatTableFormat; text: string }> = [];

  function ContextInspector() {
    const ctx = useWorkbenchCouncilContext();
    return <span data-testid="context-workspace-echo">{ctx.workspaceKey}</span>;
  }

  function Harness(props: { readonly workspace: WorkbenchWorkspaceScope }) {
    const controller = useWorkbenchCouncilController({
      workspace: props.workspace,
      runtimeClient: client,
      promptTurns: turns,
      initialTrajectoryStore: buildTrajectoryFixture(),
      initialReclaimState: pendingReclaim,
      tableData: { headers: ["Metric", "Value"], rows: [["Lanes", "4"]] },
      egressInput: { sessionId: "s1", sessionStartedAtMs: 100, auditLoggingActive: true, workOfflineEnforced: true, records: [] },
      tokenSamples,
      activeSessionId: "s1",
      rateCards: DEFAULT_CLOUD_REFERENCE_RATE_CARDS,
      activeConcurrencyLanes: 2,
      powerSource: "ac",
      onCopyTable: (payload) => { copied.push(payload); },
      nowMs: () => 5_000,
    } satisfies UseWorkbenchCouncilControllerOptions);
    return (
      <WorkbenchCouncilControllerProvider controller={controller}>
        <ContextInspector />
        <WorkbenchCouncilDrawer controller={controller} />
      </WorkbenchCouncilControllerProvider>
    );
  }

  await withMounted(<Harness workspace={localScope} />, async ({ container, rerender, byTestId, queryTestId }) => {
    assert.equal(container.querySelectorAll("select").length, 0);
    assert.equal(byTestId("context-workspace-echo").textContent, "/Users/dev/orvlet");
    assert.equal(byTestId("workbench-council-workspace-key").textContent, "/Users/dev/orvlet");
    assert.ok(byTestId("prompt-cache-inspector-panel"));

    // Live runtime hub push updates power/fleet pill, active model badge, and sub-3-bit fidelity warning!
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
        activeModelRoute: { alias: "orvlet-local", modelId: "moe-280b-q2_4", endpoint: "http://127.0.0.1:11434/v1", revision: 1 },
      });
    });

    assert.equal(byTestId("workbench-council-active-model").textContent, "moe-280b-q2_4");
    assert.equal(byTestId("power-fleet-status-pill").getAttribute("data-power-mode"), "active");
    assert.match(byTestId("ssd-wear-status").textContent ?? "", /SSD green/u);
    assert.equal(byTestId("terminal-fidelity-badge").getAttribute("data-fidelity-badge"), "unsafe_for_autonomous_shell");
    assert.match(byTestId("terminal-fidelity-shell-warning").textContent ?? "", /Autonomous shell blocked/u);

    // Keyboard ArrowRight switches tab from cache-inspector -> trajectory
    await act(async () => {
      byTestId<HTMLButtonElement>("workbench-tab-cache-inspector").dispatchEvent(
        new testDom.window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
      );
    });
    assert.equal(byTestId("workbench-tab-trajectory").getAttribute("aria-selected"), "true");
    assert.ok(byTestId("trajectory-time-travel-panel"));
    assert.equal(container.querySelectorAll("select").length, 0);

    // Scrub + fork inside drawer
    await act(async () => { byTestId<HTMLButtonElement>("trajectory-scrub-prev").click(); });
    assert.match(byTestId("trajectory-scrub-position").textContent ?? "", /Turn 1 of 2 \(t1\)/u);
    await act(async () => {
      setInputValue(byTestId<HTMLInputElement>("trajectory-fork-label-input"), "Wave C fork");
      setInputValue(byTestId<HTMLInputElement>("trajectory-fork-model-input"), "gemma4-27b-q4");
    });
    await act(async () => { byTestId<HTMLButtonElement>("trajectory-fork-submit").click(); });
    assert.match(container.textContent ?? "", /Wave C fork/u);

    // Click egress-savings tab
    await act(async () => { byTestId<HTMLButtonElement>("workbench-tab-egress-savings").click(); });
    assert.ok(byTestId("zero-egress-savings-header"));
    assert.equal(byTestId("zero-egress-state-label").textContent, "Verified Zero Egress");
    assert.equal(container.querySelectorAll("select").length, 0);

    // End key jumps to composer-controls tab
    await act(async () => {
      byTestId<HTMLButtonElement>("workbench-tab-egress-savings").dispatchEvent(
        new testDom.window.KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }),
      );
    });
    assert.equal(byTestId("workbench-tab-composer-controls").getAttribute("aria-selected"), "true");
    assert.ok(byTestId("composer-reclaim-table-controls"));

    // Esc-to-reclaim restores pending draft text & image pill
    await act(async () => {
      byTestId<HTMLTextAreaElement>("composer-draft-textarea").dispatchEvent(
        new testDom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    assert.equal(byTestId<HTMLTextAreaElement>("composer-draft-textarea").value, "Check thermal throttling budget");
    assert.ok(byTestId("composer-attachment-pill-att-1"));
    assert.equal(queryTestId("composer-reclaim-banner"), null);

    // Table copy control invokes callback
    await act(async () => { byTestId<HTMLButtonElement>("chat-table-copy-tsv").click(); });
    assert.equal(copied.length, 1);
    assert.equal(copied[0]?.format, "tsv");
    assert.match(copied[0]?.text ?? "", /Metric\tValue/u);

    // Collapse drawer keeps live badges visible, then re-open
    await act(async () => { byTestId<HTMLButtonElement>("workbench-council-collapse").click(); });
    assert.ok(byTestId("workbench-council-collapsed"));
    assert.ok(byTestId("power-fleet-status-pill"));
    assert.ok(byTestId("terminal-fidelity-badge"));
    await act(async () => { byTestId<HTMLButtonElement>("workbench-council-expand").click(); });
    assert.ok(byTestId("workbench-council-drawer"));

    // Switching to remote workspace with identical path isolates tab & badges completely!
    await rerender(<Harness workspace={remoteScope} />);
    assert.equal(byTestId("workbench-council-workspace-key").textContent, "ssh:mac-studio:/Users/dev/orvlet");
    assert.equal(byTestId("workbench-tab-cache-inspector").getAttribute("aria-selected"), "true");
    assert.equal(byTestId("terminal-fidelity-badge").getAttribute("data-fidelity-badge"), "unassessed");

    // Switching back to local workspace restores its isolated tab and live fidelity badge
    await rerender(<Harness workspace={localScope} />);
    assert.equal(byTestId("workbench-tab-composer-controls").getAttribute("aria-selected"), "true");
    assert.equal(byTestId("terminal-fidelity-badge").getAttribute("data-fidelity-badge"), "unsafe_for_autonomous_shell");
  });
});

test("useWorkbenchCouncilController standalone actions evaluate power/fleet/fidelity, switch rate cards, remove attachments, and trigger Esc reclaim", async () => {
  const initialReclaim = submitComposerDraft(
    createComposerReclaimState({
      text: "Inspect cache break",
      attachments: [
        { id: "a1", kind: "file", name: "trace.json", sizeBytes: 512 },
        { id: "a2", kind: "image", name: "shot.png", sizeBytes: 2048 },
      ],
    }),
    "turn-99",
    500,
  );
  let latestController: ReturnType<typeof useWorkbenchCouncilController> | null = null;

  function ControllerHarness() {
    const controller = useWorkbenchCouncilController({
      workspace: { workspacePath: "/Users/dev/standalone" },
      initialTab: "egress-savings",
      initialReclaimState: initialReclaim,
      tokenSamples: [{ sessionId: "s1", uncachedInputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0 }],
      activeSessionId: "s1",
      rateCards: DEFAULT_CLOUD_REFERENCE_RATE_CARDS,
      activeConcurrencyLanes: 1,
    });
    latestController = controller;
    return <WorkbenchCouncilDrawer controller={controller} />;
  }

  await withMounted(<ControllerHarness />, async ({ byTestId, queryTestId }) => {
    assert.ok(latestController);
    assert.equal(byTestId("cloud-savings-session-usd").textContent, "$15.00");
    await act(async () => { byTestId<HTMLButtonElement>("savings-rate-card-balanced-cloud-coder").click(); });
    assert.equal(byTestId("cloud-savings-session-usd").textContent, "$3.00");
    assert.equal(latestController!.selectedRateCardId, "balanced-cloud-coder");

    await act(async () => {
      await latestController!.evaluatePowerTelemetry({
        powerSource: "battery",
        batteryPercent: 18,
        thermalState: "nominal",
        profile: "balanced",
      });
      await latestController!.evaluateFleetCapacity(buildFleetInput(14));
      await latestController!.evaluateTerminalFidelity({
        modelId: "dense-48b-q4",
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
      });
    });

    assert.equal(byTestId("power-fleet-status-pill").getAttribute("data-power-mode"), "paused");
    assert.equal(byTestId("power-fleet-status-pill").getAttribute("data-ssd-verdict"), "red");
    assert.match(byTestId("power-governor-tier").textContent ?? "", /Paused \(battery floor\)/u);
    assert.match(byTestId("ssd-wear-status").textContent ?? "", /SSD red \(wear budget exceeded\)/u);
    assert.equal(byTestId("terminal-fidelity-badge").getAttribute("data-fidelity-badge"), "terminal_safe");
    assert.equal(queryTestId("terminal-fidelity-shell-warning"), null);

    await act(async () => {
      const reclaimed = latestController!.triggerEscapeReclaim();
      assert.equal(reclaimed.reclaimed, true);
    });
    assert.equal(latestController!.reclaimState.draft.attachments.length, 2);

    await act(async () => { latestController!.removeAttachment("a1"); });
    assert.deepEqual(latestController!.reclaimState.draft.attachments.map((item) => item.id), ["a2"]);
  });
});

test("Wave C UI source files enforce DESIGN.md semantic tokens, zero hardcoded hex/rgb colors, zero native <select>, and zero @orvlet/services imports", async () => {
  const uiDir = resolve(import.meta.dirname, "../src/workbench-council");
  for (const filename of ["WorkbenchCouncilDrawerAndBadges.tsx", "useWorkbenchCouncilController.tsx"]) {
    const source = await readFile(resolve(uiDir, filename), "utf8");
    const codeOnly = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu, "");
    assert.equal(/#[0-9a-fA-F]{3,8}\b/u.test(codeOnly), false, `${filename} must not hardcode hex colors`);
    assert.equal(/\b(?:rgb|rgba|hsl|hsla)\s*\(/u.test(codeOnly), false, `${filename} must not hardcode rgb/hsl colors`);
    assert.equal(/<select\b/iu.test(codeOnly), false, `${filename} must not render native <select>`);
    assert.equal(/@orvlet\/services/u.test(codeOnly), false, `${filename} must not import @orvlet/services`);
    assert.equal(/\btext-(?:xs|sm|base|lg|xl)\b/u.test(codeOnly), false, `${filename} must use text-ui-* tokens only`);
  }
});
