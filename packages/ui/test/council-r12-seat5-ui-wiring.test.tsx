// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure-CPU React 19 + JSDOM tests for Round 12 Seat 5:
// - #3391 FleetCapacityPlannerCard
// - #3428 + #3391 live WorkbenchCouncilDrawer tab integration ("capacity" & "presets")
// - #3394 AutonomousShellQuantGuardBanner & TerminalFidelityBadge interactive guard
// - #3402 WebFetchOriginScopePill fail-closed origin scoping
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test, { after } from "node:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  createWebFetchPermissionStore,
  evaluateWebFetchPermission,
  type WebFetchPermissionStore,
} from "@orvlet/shared/workbench/composer-reclaim-and-scoping";
import {
  planFleetConcurrencyCapacity,
} from "@orvlet/shared/wave-a/fleet-capacity-and-effort-router";
import type { CodingAgentTurnTelemetry } from "@orvlet/shared/cli-and-ops/harness-presets-and-telemetry";
import { resolveWorkspaceKey } from "@orvlet/shared/workspace-key";
import {
  AutonomousShellQuantGuardBanner,
  FleetCapacityPlannerCard,
  TerminalFidelityBadge,
  WORKBENCH_COUNCIL_TABS,
  WebFetchOriginScopePill,
  WorkbenchCouncilDrawer,
  buildWorkbenchTerminalFidelitySnapshot,
  useWorkbenchCouncilController,
  type WorkbenchCouncilRuntimeClient,
  type WorkbenchFleetCapacityInput,
  type WorkbenchFleetPlanResult,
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
    await act(async () => {
      root.render(next);
    });
  };
  try {
    await rerender(element);
    await run({ container, rerender, byTestId, queryTestId });
  } finally {
    await act(async () => {
      root.unmount();
    });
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
const ALT_CHECKPOINT_SHA = "b".repeat(64);
const SUITE_SHA = "c".repeat(64);
const POLICY = { suiteSha256: SUITE_SHA, minCases: 2, minCodingSolveRate: 0.75, minTerminalTop1Rate: 0.75 };

function buildFleetInput(overrides?: {
  readonly unifiedRamGiB?: number;
  readonly reservedGiB?: number;
  readonly physicalGiB?: number;
  readonly logicalGiB?: number;
  readonly additionalLaneId?: string;
}): WorkbenchFleetCapacityInput {
  const gib = 2 ** 30;
  const physicalGiB = overrides?.physicalGiB ?? 2.0;
  const logicalGiB = overrides?.logicalGiB ?? 1.5;
  return {
    unifiedRamGiB: overrides?.unifiedRamGiB ?? 64,
    reservedGiB: overrides?.reservedGiB ?? 12,
    greenHeadroomGiB: 8,
    models: [
      { id: "qwen3-32b-q4", residentWeightsGiB: 18 },
      { id: "holo4-sidecar-q4", residentWeightsGiB: 4 },
    ],
    lanes: [
      { id: "coding", modelId: "qwen3-32b-q4", baseSessions: 2, contextTokens: 32_768, kvKiBPerToken: 64 },
      { id: "vision", modelId: "holo4-sidecar-q4", baseSessions: 1, contextTokens: 16_384, kvKiBPerToken: 32 },
    ],
    additionalLaneId: overrides?.additionalLaneId ?? "coding",
    wear: {
      before: { atMs: 1_000, logicalCacheBytes: 1_000_000, physicalSsdBytes: 1_000_000 },
      after: {
        atMs: 3_601_000,
        logicalCacheBytes: 1_000_000 + Math.round(logicalGiB * gib),
        physicalSsdBytes: 1_000_000 + Math.round(physicalGiB * gib),
      },
      nowMs: 3_602_000,
      maxSampleAgeMs: 4_000_000,
      maxWriteGiBPerHour: 10,
      maxWriteAmplification: 3,
    },
  };
}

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
      return () => {
        bucket?.delete(listener);
      };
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

test("#3391 FleetCapacityPlannerCard renders UMA weights/KV/sidecar budget, lane switching, SSD gauge, and overcommit/wear alerts with zero <select>", async () => {
  const laneEvents: Array<{ laneId: string; plan: WorkbenchFleetPlanResult }> = [];
  const greenInput = buildFleetInput();

  await withMounted(
    <FleetCapacityPlannerCard
      input={greenInput}
      sidecarUmaGiB={3.5}
      onSelectAdditionalLane={(laneId, nextPlan) => {
        laneEvents.push({ laneId, plan: nextPlan });
      }}
    />,
    async ({ container, rerender, byTestId, queryTestId }) => {
      assert.equal(container.querySelectorAll("select").length, 0);
      assert.equal(byTestId("fleet-capacity-planner-card").getAttribute("data-fleet-verdict"), "green");
      assert.equal(byTestId("fleet-capacity-status-badge").textContent, "Fit · Green");
      assert.equal(byTestId("fleet-capacity-resident-weights").textContent, "22.0 GiB");
      assert.equal(byTestId("fleet-capacity-kv-budget").textContent, "4.5 GiB");
      assert.equal(byTestId("fleet-capacity-uma-reserve").textContent, "12.0 GiB");
      assert.equal(byTestId("fleet-capacity-headroom").textContent, "25.5 GiB");
      assert.match(byTestId("fleet-capacity-lane-coding").textContent ?? "", /2 × 32k tok × 64 KiB\/tok = 4\.0 GiB/u);
      assert.match(byTestId("fleet-capacity-ssd-rate").textContent ?? "", /2\.0 GiB\/hr \/ 10\.0 GiB\/hr/u);
      assert.match(byTestId("fleet-capacity-ssd-amplification").textContent ?? "", /1\.33× amp \(max 3\.0×\)/u);
      assert.equal(byTestId("fleet-capacity-ssd-gauge").getAttribute("role"), "progressbar");
      assert.equal(queryTestId("fleet-capacity-alert"), null);

      // Switching scaling lane via SegmentedControl recomputes safe additional sessions (vision lane uses 0.5 GiB/session vs 2.0 GiB/session)
      const beforeSafe = byTestId("fleet-capacity-safe-sessions").textContent;
      await act(async () => {
        byTestId<HTMLButtonElement>("fleet-capacity-lane-option-vision").click();
      });
      assert.equal(laneEvents.length, 1);
      assert.equal(laneEvents[0]?.laneId, "vision");
      assert.notEqual(byTestId("fleet-capacity-safe-sessions").textContent, beforeSafe);
      assert.equal(container.querySelectorAll("select").length, 0);

      // UMA overcommit triggers red Overcommitted status + role="alert"
      await rerender(<FleetCapacityPlannerCard input={buildFleetInput({ unifiedRamGiB: 32, reservedGiB: 12 })} />);
      assert.equal(byTestId("fleet-capacity-planner-card").getAttribute("data-headroom-verdict"), "red");
      assert.match(byTestId("fleet-capacity-status-badge").textContent ?? "", /Overcommitted/u);
      const umaAlert = byTestId("fleet-capacity-alert");
      assert.equal(umaAlert.getAttribute("role"), "alert");
      assert.match(umaAlert.textContent ?? "", /UMA headroom breached/u);

      // SSD write-amplification / write-rate breach triggers red wear alert
      await rerender(<FleetCapacityPlannerCard input={buildFleetInput({ physicalGiB: 14, logicalGiB: 1.5 })} />);
      assert.equal(byTestId("fleet-capacity-planner-card").getAttribute("data-ssd-verdict"), "red");
      assert.match(byTestId("fleet-capacity-status-badge").textContent ?? "", /SSD wear breach/u);
      const ssdAlert = byTestId("fleet-capacity-alert");
      assert.equal(ssdAlert.getAttribute("role"), "alert");
      assert.match(ssdAlert.textContent ?? "", /SSD write or amplification budget exceeded/u);

      // Invalid fleet input fails closed
      await rerender(<FleetCapacityPlannerCard input={{ unifiedRamGiB: -4 }} />);
      assert.equal(byTestId("fleet-capacity-planner-card").getAttribute("data-fleet-verdict"), "invalid");
      assert.equal(byTestId("fleet-capacity-status-badge").textContent, "Invalid plan");
      assert.equal(byTestId("fleet-capacity-alert").getAttribute("role"), "alert");

      // Snapshot-only plan rendering works cleanly
      await rerender(<FleetCapacityPlannerCard plan={planFleetConcurrencyCapacity(greenInput)} />);
      assert.equal(byTestId("fleet-capacity-planner-card").getAttribute("data-fleet-verdict"), "green");
      assert.equal(byTestId("fleet-capacity-headroom").textContent, "25.5 GiB");

      // Empty state
      await rerender(<FleetCapacityPlannerCard />);
      assert.equal(byTestId("fleet-capacity-planner-card").getAttribute("data-fleet-verdict"), "unassessed");
      assert.ok(byTestId("fleet-capacity-empty"));
    },
  );
});

test("#3428 + #3391 + #3394 + #3402 WorkbenchCouncilDrawer mounts FleetCapacityPlannerCard, HarnessPresetSwitcherCard, quant guard banner, and WebFetchOriginScopePill with zero <select>", async () => {
  const { client, push } = createMockRuntimeClient();
  const localScope: WorkbenchWorkspaceScope = { workspacePath: "/Users/dev/orvlet" };
  const remoteScope: WorkbenchWorkspaceScope = {
    workspacePath: "/Users/dev/orvlet",
    workspaceIdentity: "ssh:studio-m4:/Users/dev/orvlet",
  };
  let shellRuns = 0;

  const sampleTurns: CodingAgentTurnTelemetry[] = [
    {
      taskId: "t1",
      presetId: "structured-tools",
      passed: true,
      inputTokens: 1000,
      cachedInputTokens: 850,
      outputTokens: 150,
      agentWallMs: 1100,
      totalTaskWallMs: 1500,
      toolCalls: [
        { toolName: "read_file", scope: "main" },
        { toolName: "edit_file", scope: "main" },
      ],
      refusalOutcome: "none",
      requestedModel: "Qwen/Qwen3.8-27B",
      servedModel: "Qwen/Qwen3.8-27B",
    },
  ];

  function DrawerHarness(props: { readonly workspace: WorkbenchWorkspaceScope }) {
    const controller = useWorkbenchCouncilController({
      workspace: props.workspace,
      runtimeClient: client,
      fleetCapacityInput: buildFleetInput(),
      sidecarUmaGiB: 2.0,
      presetModelId: "Qwen/Qwen3.8-27B",
      telemetryTurns: sampleTurns,
      onRunAutonomousShell: () => {
        shellRuns += 1;
      },
      nowMs: () => 5_000,
    });
    return <WorkbenchCouncilDrawer controller={controller} />;
  }

  await withMounted(<DrawerHarness workspace={localScope} />, async ({ container, rerender, byTestId, queryTestId }) => {
    // Tab ordering invariant: cache-inspector -> trajectory first, composer-controls last
    assert.equal(WORKBENCH_COUNCIL_TABS[0]?.id, "cache-inspector");
    assert.equal(WORKBENCH_COUNCIL_TABS[1]?.id, "trajectory");
    assert.equal(WORKBENCH_COUNCIL_TABS.at(-1)?.id, "composer-controls");

    // Click "capacity" tab -> mounts FleetCapacityPlannerCard
    await act(async () => {
      byTestId<HTMLButtonElement>("workbench-tab-capacity").click();
    });
    assert.equal(byTestId("workbench-tab-capacity").getAttribute("aria-selected"), "true");
    assert.ok(byTestId("fleet-capacity-planner-card"));
    assert.equal(byTestId("fleet-capacity-status-badge").textContent, "Fit · Green");
    assert.equal(container.querySelectorAll("select").length, 0);

    // Click "presets" tab -> mounts HarnessPresetSwitcherCard using active/fallback model
    await act(async () => {
      byTestId<HTMLButtonElement>("workbench-tab-presets").click();
    });
    assert.equal(byTestId("workbench-tab-presets").getAttribute("aria-selected"), "true");
    assert.ok(byTestId("harness-preset-switcher-card"));
    assert.equal(byTestId("harness-preset-switcher-card").getAttribute("data-active-preset"), "structured-tools");
    assert.equal(container.querySelectorAll("select").length, 0);

    // Override preset to patch-centric on Qwen -> affinity alert renders
    await act(async () => {
      byTestId<HTMLButtonElement>("harness-preset-option-patch-centric").click();
    });
    assert.equal(byTestId("harness-preset-switcher-card").getAttribute("data-active-preset"), "patch-centric");
    assert.ok(byTestId("harness-preset-affinity-warning"));

    // Live hub push with caution checkpoint surfaces AutonomousShellQuantGuardBanner inside drawer
    await act(async () => {
      push(localScope, {
        lastTerminalFidelity: buildWorkbenchTerminalFidelitySnapshot({
          modelId: "qwen3-32b-q4-unverified",
          autonomousShellMode: true,
          classificationInput: { checkpointSha256: CHECKPOINT_SHA, effectiveBitsPerWeight: 4, policy: POLICY },
        }),
        activeModelRoute: { alias: "orvlet-local", modelId: "gpt-5.4-codex", endpoint: "http://127.0.0.1:11434/v1", revision: 1 },
      });
    });
    assert.equal(byTestId("harness-preset-model-id").textContent, "gpt-5.4-codex");
    assert.equal(byTestId("autonomous-shell-quant-guard-banner").getAttribute("data-guard-state"), "caution_pending");
    assert.equal(byTestId<HTMLButtonElement>("quant-guard-run-shell-button").disabled, true);

    // Confirming caution enables autonomous shell run
    await act(async () => {
      byTestId<HTMLButtonElement>("quant-guard-caution-confirm-button").click();
    });
    assert.equal(byTestId("autonomous-shell-quant-guard-banner").getAttribute("data-guard-state"), "caution_confirmed");
    assert.equal(byTestId<HTMLButtonElement>("quant-guard-run-shell-button").disabled, false);
    await act(async () => {
      byTestId<HTMLButtonElement>("quant-guard-run-shell-button").click();
    });
    assert.equal(shellRuns, 1);

    // Pushing sub-3-bit checkpoint resets confirmation and hard-blocks shell execution
    await act(async () => {
      push(localScope, {
        lastTerminalFidelity: buildWorkbenchTerminalFidelitySnapshot({
          modelId: "moe-280b-q2_4",
          autonomousShellMode: true,
          classificationInput: { checkpointSha256: ALT_CHECKPOINT_SHA, effectiveBitsPerWeight: 2.4, policy: POLICY },
        }),
      });
    });
    assert.equal(byTestId("autonomous-shell-quant-guard-banner").getAttribute("data-guard-state"), "blocked");
    assert.equal(queryTestId("quant-guard-caution-confirm-button"), null);
    assert.equal(byTestId<HTMLButtonElement>("quant-guard-run-shell-button").disabled, true);

    // Click "composer-controls" tab -> mounts both ComposerReclaimAndTableCopyControls and WebFetchOriginScopePill
    await act(async () => {
      byTestId<HTMLButtonElement>("workbench-tab-composer-controls").click();
    });
    assert.ok(byTestId("composer-reclaim-table-controls"));
    assert.ok(byTestId("web-fetch-scope-pill"));
    assert.equal(container.querySelectorAll("select").length, 0);

    // Grant an origin in local workspace, then verify remote workspace stays isolated
    await act(async () => {
      setInputValue(byTestId<HTMLInputElement>("web-fetch-origin-input"), "https://docs.orvlet.dev/guide");
    });
    await act(async () => {
      byTestId<HTMLButtonElement>("web-fetch-grant-button").click();
    });
    assert.ok(byTestId("web-fetch-allowed-origin-https://docs.orvlet.dev"));

    await rerender(<DrawerHarness workspace={remoteScope} />);
    assert.equal(byTestId("workbench-council-workspace-key").textContent, "ssh:studio-m4:/Users/dev/orvlet");
    assert.equal(queryTestId("autonomous-shell-quant-guard-banner"), null);
    await act(async () => {
      byTestId<HTMLButtonElement>("workbench-tab-composer-controls").click();
    });
    assert.equal(queryTestId("web-fetch-allowed-origin-https://docs.orvlet.dev"), null);
  });
});

test("#3394 AutonomousShellQuantGuardBanner and TerminalFidelityBadge hard-block <3 bpw and require explicit confirmation for caution", async () => {
  let runs = 0;
  const sub3BitInput = {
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
  };
  const cautionInput = { checkpointSha256: CHECKPOINT_SHA, effectiveBitsPerWeight: 4, policy: POLICY };
  const safeInput = {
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
  };

  await withMounted(
    <AutonomousShellQuantGuardBanner
      modelId="moe-280b-q2_4"
      classificationInput={sub3BitInput}
      onRunAutonomousShell={() => {
        runs += 1;
      }}
    />,
    async ({ rerender, byTestId, queryTestId }) => {
      // Sub-3-bit is hard-blocked with no confirmation override
      assert.equal(byTestId("autonomous-shell-quant-guard-banner").getAttribute("role"), "alert");
      assert.equal(byTestId("autonomous-shell-quant-guard-banner").getAttribute("data-guard-state"), "blocked");
      assert.equal(byTestId("quant-guard-bpw").textContent, "2.4 bpw");
      assert.equal(queryTestId("quant-guard-caution-confirm-button"), null);
      const runBtn = byTestId<HTMLButtonElement>("quant-guard-run-shell-button");
      assert.equal(runBtn.disabled, true);
      await act(async () => {
        runBtn.click();
      });
      assert.equal(runs, 0);

      // Caution requires explicit confirmation before enabling shell execution
      await rerender(
        <AutonomousShellQuantGuardBanner
          modelId="qwen3-32b-q4-unverified"
          classificationInput={cautionInput}
          onRunAutonomousShell={() => {
            runs += 1;
          }}
        />,
      );
      assert.equal(byTestId("autonomous-shell-quant-guard-banner").getAttribute("role"), "alert");
      assert.equal(byTestId("autonomous-shell-quant-guard-banner").getAttribute("data-guard-state"), "caution_pending");
      assert.equal(byTestId<HTMLButtonElement>("quant-guard-run-shell-button").disabled, true);

      await act(async () => {
        byTestId<HTMLButtonElement>("quant-guard-caution-confirm-button").click();
      });
      assert.equal(byTestId("autonomous-shell-quant-guard-banner").getAttribute("role"), "status");
      assert.equal(byTestId("autonomous-shell-quant-guard-banner").getAttribute("data-guard-state"), "caution_confirmed");
      assert.equal(byTestId<HTMLButtonElement>("quant-guard-run-shell-button").disabled, false);

      await act(async () => {
        byTestId<HTMLButtonElement>("quant-guard-run-shell-button").click();
      });
      assert.equal(runs, 1);

      // Terminal-safe clears directly without confirmation step
      await rerender(
        <AutonomousShellQuantGuardBanner
          modelId="dense-48b-q4"
          classificationInput={safeInput}
          onRunAutonomousShell={() => {
            runs += 1;
          }}
        />,
      );
      assert.equal(byTestId("autonomous-shell-quant-guard-banner").getAttribute("role"), "status");
      assert.equal(byTestId("autonomous-shell-quant-guard-banner").getAttribute("data-guard-state"), "allowed");
      assert.equal(queryTestId("quant-guard-caution-confirm-button"), null);
      await act(async () => {
        byTestId<HTMLButtonElement>("quant-guard-run-shell-button").click();
      });
      assert.equal(runs, 2);
    },
  );

  // TerminalFidelityBadge optional inline caution confirm appears ONLY for caution, never for unsafe_for_autonomous_shell
  const confirmCalls: boolean[] = [];
  await withMounted(
    <TerminalFidelityBadge
      modelId="qwen3-32b-q4-unverified"
      autonomousShellMode={true}
      classificationInput={cautionInput}
      cautionConfirmed={false}
      onConfirmCaution={(next) => confirmCalls.push(next)}
    />,
    async ({ rerender, byTestId, queryTestId }) => {
      const btn = byTestId<HTMLButtonElement>("terminal-fidelity-caution-confirm");
      await act(async () => {
        btn.click();
      });
      assert.deepEqual(confirmCalls, [true]);

      await rerender(
        <TerminalFidelityBadge
          modelId="moe-280b-q2_4"
          autonomousShellMode={true}
          classificationInput={sub3BitInput}
          cautionConfirmed={false}
          onConfirmCaution={(next) => confirmCalls.push(next)}
        />,
      );
      assert.equal(queryTestId("terminal-fidelity-caution-confirm"), null);
    },
  );
});

test("#3402 WebFetchOriginScopePill grants exact normalized origins, revokes them, and rejects wildcard/unsafe origins fail-closed", async () => {
  let latestStore: WebFetchPermissionStore = createWebFetchPermissionStore();

  await withMounted(
    <WebFetchOriginScopePill
      onStoreChange={(next) => {
        latestStore = next;
      }}
      nowMs={() => 12_345}
    />,
    async ({ container, byTestId, queryTestId }) => {
      assert.equal(container.querySelectorAll("select").length, 0);
      assert.equal(byTestId("web-fetch-scope-count").textContent, "0 origins");

      // Reject wildcard origin fail-closed
      await act(async () => {
        setInputValue(byTestId<HTMLInputElement>("web-fetch-origin-input"), "https://*.example.com");
      });
      await act(async () => {
        byTestId<HTMLButtonElement>("web-fetch-grant-button").click();
      });
      assert.equal(byTestId("web-fetch-scope-error").getAttribute("role"), "alert");
      assert.match(byTestId("web-fetch-scope-error").textContent ?? "", /Wildcard origins are prohibited/u);
      assert.equal(Object.keys(latestStore.rules).length, 0);

      // Reject unsafe javascript: scheme fail-closed
      await act(async () => {
        setInputValue(byTestId<HTMLInputElement>("web-fetch-origin-input"), "javascript:alert(1)");
      });
      await act(async () => {
        byTestId<HTMLButtonElement>("web-fetch-grant-button").click();
      });
      assert.match(byTestId("web-fetch-scope-error").textContent ?? "", /Unsupported scheme/u);
      assert.equal(Object.keys(latestStore.rules).length, 0);

      // Reject embedded credentials fail-closed
      await act(async () => {
        setInputValue(byTestId<HTMLInputElement>("web-fetch-origin-input"), "https://user:secret@docs.example.com");
      });
      await act(async () => {
        byTestId<HTMLButtonElement>("web-fetch-grant-button").click();
      });
      assert.match(byTestId("web-fetch-scope-error").textContent ?? "", /Embedded credentials/u);
      assert.equal(Object.keys(latestStore.rules).length, 0);

      // Grant exact origin with default port & path -> normalized to https://docs.example.com
      await act(async () => {
        setInputValue(byTestId<HTMLInputElement>("web-fetch-origin-input"), "https://DOCS.Example.com:443/api/v1?x=1");
      });
      await act(async () => {
        byTestId<HTMLButtonElement>("web-fetch-grant-button").click();
      });
      assert.equal(queryTestId("web-fetch-scope-error"), null);
      assert.equal(byTestId("web-fetch-scope-count").textContent, "1 origin");
      assert.ok(byTestId("web-fetch-allowed-origin-https://docs.example.com"));
      assert.equal(
        evaluateWebFetchPermission(latestStore, "https://docs.example.com/other-page", 12_500).allowed,
        true,
      );
      assert.equal(
        evaluateWebFetchPermission(latestStore, "https://sub.docs.example.com/page", 12_500).allowed,
        false,
      );

      // Revoke removes exact origin rule
      await act(async () => {
        byTestId<HTMLButtonElement>("web-fetch-revoke-https://docs.example.com").click();
      });
      assert.equal(byTestId("web-fetch-scope-count").textContent, "0 origins");
      assert.equal(queryTestId("web-fetch-allowed-origin-https://docs.example.com"), null);
      assert.equal(
        evaluateWebFetchPermission(latestStore, "https://docs.example.com/other-page", 12_600).allowed,
        false,
      );
    },
  );
});

test("Round 12 Seat 5 UI files enforce DESIGN.md semantic tokens, zero <select>, <= 400 lines, and zero forbidden imports", async () => {
  const uiDir = resolve(import.meta.dirname, "../src/workbench-council");
  const files = [
    "FleetCapacityPlannerCard.tsx",
    "AutonomousShellQuantGuardBanner.tsx",
    "WebFetchOriginScopePill.tsx",
    "WorkbenchCouncilStatusBadges.tsx",
    "WorkbenchCouncilDrawerAndBadges.tsx",
    "useWorkbenchCouncilController.tsx",
    "workbenchCouncilState.ts",
    "workbenchCouncilTypes.ts",
  ];
  for (const filename of files) {
    const source = await readFile(resolve(uiDir, filename), "utf8");
    const lineCount = source.split(/\r?\n/u).length;
    assert.ok(lineCount <= 400, `${filename} has ${lineCount} lines (must be <= 400)`);
    const codeOnly = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu, "");
    assert.equal(/#[0-9a-fA-F]{3,8}\b/u.test(codeOnly), false, `${filename} must not hardcode hex colors`);
    assert.equal(/\b(?:rgb|rgba|hsl|hsla)\s*\(/u.test(codeOnly), false, `${filename} must not hardcode rgb/hsl colors`);
    assert.equal(/<select\b/iu.test(codeOnly), false, `${filename} must not render native <select>`);
    assert.equal(/@orvlet\/(?:services|server)/u.test(codeOnly), false, `${filename} must not import @orvlet/services or @orvlet/server`);
    assert.equal(/["']node:/u.test(codeOnly), false, `${filename} must not import node:* builtins`);
    assert.equal(/\btext-(?:xs|sm|base|lg|xl)\b/u.test(codeOnly), false, `${filename} must use text-ui-* tokens only`);
  }
});
