// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Pure workspace slice initialization and power/fleet projection helpers for useWorkbenchCouncilController.
 * Browser-safe: imports only @orvlet/shared contracts and workbenchCouncilTypes.
 */
import type { PromptCacheBreakReport } from "@orvlet/shared/workbench/prompt-cache-inspector";
import { createTrajectoryStore, type TrajectoryStoreState } from "@orvlet/shared/workbench/trajectory-time-travel";
import {
  DEFAULT_CLOUD_REFERENCE_RATE_CARDS,
  type CloudSavingsCustomRateOverride,
} from "@orvlet/shared/workbench/zero-egress-and-savings";
import { resolveWorkspaceKey } from "@orvlet/shared/workspace-key";
import { readPersistedCloudSavingsPricing } from "./cloudSavingsPricingStorage.js";
import { readPersistedHarnessPreset } from "./harnessPresetStorage.js";
import {
  createComposerReclaimState,
  createWebFetchPermissionStore,
  type ChatTableFormat,
  type ComposerReclaimState,
  type ReclaimEscapeResult,
  type WebFetchPermissionStore,
} from "@orvlet/shared/workbench/composer-reclaim-and-scoping";
import {
  createInitialPowerGovernorState,
  type PowerBudgetDecision,
  type PowerGovernorHysteresisState,
  type PowerSource,
  type ThermalState,
} from "@orvlet/shared/workbench/power-budget-governor";
import { planFleetConcurrencyCapacity } from "@orvlet/shared/wave-a/fleet-capacity-and-effort-router";
import type { HarnessToolSurfacePresetId } from "@orvlet/shared/cli-and-ops/harness-presets-and-telemetry";
import type {
  UseWorkbenchCouncilControllerOptions,
  WorkbenchCouncilTabId,
  WorkbenchFleetPlanResult,
  WorkbenchPowerAndFleetStatus,
  WorkbenchTerminalFidelitySnapshot,
} from "./workbenchCouncilTypes.js";

export interface WorkbenchWorkspaceSlice {
  readonly activeTab: WorkbenchCouncilTabId;
  readonly isOpen: boolean;
  readonly selectedCacheTurnIndex: number | undefined;
  readonly lastSelectedCacheReport: PromptCacheBreakReport | null;
  readonly trajectoryStore: TrajectoryStoreState;
  readonly activeBranchId: string;
  readonly compareBranchId: string | null;
  readonly activeTurnId: string | undefined;
  readonly reclaimState: ComposerReclaimState;
  readonly lastReclaimResult: ReclaimEscapeResult | null;
  readonly plainTextMode: boolean;
  readonly selectedRateCardId: string;
  readonly customRateOverride: CloudSavingsCustomRateOverride | null;
  readonly selectedHarnessPresetId: HarnessToolSurfacePresetId | undefined;
  readonly quantCautionConfirmed: boolean;
  readonly webFetchStore: WebFetchPermissionStore;
  readonly lastCopiedTable: { readonly format: ChatTableFormat; readonly text: string } | null;
  readonly powerHysteresis: PowerGovernorHysteresisState;
  readonly powerDecision: PowerBudgetDecision | null;
  readonly powerSource?: PowerSource;
  readonly thermalState?: ThermalState;
  readonly fleetPlan: WorkbenchFleetPlanResult | null;
  readonly terminalFidelity: WorkbenchTerminalFidelitySnapshot | null;
  readonly activeModelId: string | null;
  readonly hubRevision: number;
}

export function fidelityFingerprint(snapshot: WorkbenchTerminalFidelitySnapshot | null): string {
  if (!snapshot) return "none";
  return `${snapshot.modelId ?? ""}:${snapshot.badge}:${snapshot.reason}:${snapshot.effectiveBitsPerWeight ?? ""}`;
}

export function createInitialWorkspaceSlice(
  options: UseWorkbenchCouncilControllerOptions,
): WorkbenchWorkspaceSlice {
  const store = options.initialTrajectoryStore ?? createTrajectoryStore();
  const rateCards = options.rateCards ?? DEFAULT_CLOUD_REFERENCE_RATE_CARDS;
  const workspaceKey = resolveWorkspaceKey(options.workspace);
  const persistedPricing = readPersistedCloudSavingsPricing(workspaceKey);
  const persistedHarnessPreset = readPersistedHarnessPreset(workspaceKey);
  const initialFleetPlan =
    options.initialFleetPlan !== undefined
      ? options.initialFleetPlan
      : options.fleetCapacityInput !== undefined
        ? planFleetConcurrencyCapacity(options.fleetCapacityInput)
        : null;
  return {
    activeTab: options.initialTab ?? "cache-inspector",
    isOpen: options.initialOpen ?? true,
    selectedCacheTurnIndex: undefined,
    lastSelectedCacheReport: null,
    trajectoryStore: store,
    activeBranchId: store.rootBranchId,
    compareBranchId: null,
    activeTurnId: store.branches[store.rootBranchId]?.headTurnId ?? undefined,
    reclaimState: options.initialReclaimState ?? createComposerReclaimState(),
    lastReclaimResult: null,
    plainTextMode: options.initialPlainTextMode ?? false,
    selectedRateCardId:
      options.initialRateCardId ??
      persistedPricing?.selectedRateCardId ??
      rateCards[0]?.id ??
      DEFAULT_CLOUD_REFERENCE_RATE_CARDS[0]!.id,
    customRateOverride:
      options.initialCustomRateOverride !== undefined
        ? options.initialCustomRateOverride
        : (persistedPricing?.customRateOverride ?? null),
    selectedHarnessPresetId: options.initialHarnessPresetId ?? persistedHarnessPreset,
    quantCautionConfirmed: false,
    webFetchStore: options.initialWebFetchStore ?? createWebFetchPermissionStore(),
    lastCopiedTable: null,
    powerHysteresis: options.initialPowerDecision?.nextState ?? createInitialPowerGovernorState(),
    powerDecision: options.initialPowerDecision ?? null,
    ...(options.powerSource ? { powerSource: options.powerSource } : {}),
    ...(options.thermalState ? { thermalState: options.thermalState } : {}),
    fleetPlan: initialFleetPlan,
    terminalFidelity: options.initialTerminalFidelity ?? null,
    activeModelId: null,
    hubRevision: -1,
  };
}

export function derivePowerAndFleetStatus(
  slice: WorkbenchWorkspaceSlice,
  options: Pick<UseWorkbenchCouncilControllerOptions, "activeConcurrencyLanes" | "powerSource" | "thermalState">,
): WorkbenchPowerAndFleetStatus {
  const plan = slice.fleetPlan;
  const powerSource = slice.powerSource ?? options.powerSource;
  const thermalState = slice.thermalState ?? options.thermalState;
  return {
    powerDecision: slice.powerDecision,
    ...(powerSource ? { powerSource } : {}),
    ...(thermalState ? { thermalState } : {}),
    fleetVerdict: plan?.ok ? plan.verdict : null,
    activeConcurrencyLanes: options.activeConcurrencyLanes ?? 0,
    maxSafeConcurrentSessions: plan?.ok ? plan.maxSafeConcurrentSessions : (slice.powerDecision?.maxConcurrency ?? null),
    headroomGiB: plan?.ok ? plan.headroomGiB : null,
    ssdVerdict: plan?.ok ? plan.ssd.verdict : null,
    ssdWriteGiBPerHour: plan?.ok ? plan.ssd.writeGiBPerHour : null,
    ssdAmplification: plan?.ok ? plan.ssd.amplification : null,
    ssdReason: plan?.ok ? plan.ssd.reason : null,
  };
}
