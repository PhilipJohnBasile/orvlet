// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Shared types, tab descriptors, and pure terminal-fidelity helper for the Workbench Council UI.
 * Browser-safe: imports only @orvlet/shared contracts and sibling UI prop types.
 */
import type { PromptCacheBreakReport, PromptCacheInspectionOptions, PromptCacheTimelineSummary, PromptTurnSnapshot } from "@orvlet/shared/workbench/prompt-cache-inspector";
import type { ForkTrajectoryInput, TrajectoryStoreState } from "@orvlet/shared/workbench/trajectory-time-travel";
import type { CloudModelRateCard, CloudSavingsCustomRateOverride } from "@orvlet/shared/workbench/zero-egress-and-savings";
import type {
  ChatTableFormat,
  ComposerDraft,
  ComposerReclaimState,
  ReclaimEscapeResult,
  WebFetchPermissionStore,
} from "@orvlet/shared/workbench/composer-reclaim-and-scoping";
import type {
  PowerBudgetDecision,
  PowerSource,
  PowerTelemetryInput,
  ThermalState,
} from "@orvlet/shared/workbench/power-budget-governor";
import type {
  fleetCapacitySchema,
  planFleetConcurrencyCapacity,
} from "@orvlet/shared/wave-a/fleet-capacity-and-effort-router";
import {
  classifyTerminalQuantizationFidelity,
  type TerminalFidelityBadge,
} from "@orvlet/shared/wave-a/quant-badges-holo4-and-vault";
import type {
  HarnessPresetRecommendation,
  HarnessToolSurfacePresetId,
} from "@orvlet/shared/cli-and-ops/harness-presets-and-telemetry";
import type { StructuredChatTableData } from "./ComposerReclaimAndTableCopyControls.js";
import type { ZeroEgressAndSavingsHeaderProps } from "./ZeroEgressAndSavingsHeader.js";

export type WorkbenchCouncilTabId =
  | "cache-inspector"
  | "trajectory"
  | "egress-savings"
  | "capacity"
  | "presets"
  | "composer-controls";

export const WORKBENCH_COUNCIL_TABS: readonly { readonly id: WorkbenchCouncilTabId; readonly label: string }[] = [
  { id: "cache-inspector", label: "Cache inspector" },
  { id: "trajectory", label: "Trajectory" },
  { id: "egress-savings", label: "Egress & savings" },
  { id: "capacity", label: "Fleet capacity" },
  { id: "presets", label: "Harness presets" },
  { id: "composer-controls", label: "Composer controls" },
];

export interface WorkbenchWorkspaceScope {
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
}

export type WorkbenchFleetCapacityInput = ReturnType<typeof fleetCapacitySchema.parse>;
export type WorkbenchFleetPlanResult = ReturnType<typeof planFleetConcurrencyCapacity>;

export interface WorkbenchTerminalFidelitySnapshot {
  readonly modelId?: string;
  readonly effectiveBitsPerWeight?: number;
  readonly badge: TerminalFidelityBadge;
  readonly reason: string;
  readonly autonomousShellMode: boolean;
  readonly autonomousShellAllowed: boolean;
  readonly admissionDecision: "allow" | "warn" | "block";
  readonly guidance: string;
}

export interface WorkbenchPowerAndFleetStatus {
  readonly powerDecision: PowerBudgetDecision | null;
  readonly powerSource?: PowerSource;
  readonly thermalState?: ThermalState;
  readonly fleetVerdict: "green" | "amber" | "red" | null;
  readonly activeConcurrencyLanes: number;
  readonly maxSafeConcurrentSessions: number | null;
  readonly headroomGiB: number | null;
  readonly ssdVerdict: "green" | "amber" | "red" | null;
  readonly ssdWriteGiBPerHour: number | null;
  readonly ssdAmplification: number | null;
  readonly ssdReason: string | null;
}

export interface WorkbenchHubSnapshotView {
  readonly workspaceKey: string;
  readonly revision: number;
  readonly updatedAt?: string;
  /** Latest real Local Host pmset sample (battery, Low Power Mode, thermal) when the host sampler is on. */
  readonly powerSample?: {
    readonly powerSource: "ac" | "battery";
    readonly batteryPercent: number;
    readonly lowPowerMode: boolean;
    readonly thermalState: "nominal" | "fair" | "serious" | "critical";
    readonly sampledAt: string;
  } | null;
  readonly powerAndFleet: {
    readonly lastPowerDecision: PowerBudgetDecision | null;
    readonly lastFleetPlan: WorkbenchFleetPlanResult | null;
    readonly lastTerminalFidelity: WorkbenchTerminalFidelitySnapshot | null;
    readonly activeModelRoute: {
      readonly alias: string;
      readonly modelId: string;
      readonly endpoint: string;
      readonly revision: number;
    } | null;
  };
}

export interface EvaluateWorkbenchTerminalFidelityParams {
  readonly modelId?: string;
  readonly classificationInput: unknown;
  readonly autonomousShellMode?: boolean;
}

/** Thin structural client adapter — ICouncilRuntimeHub satisfies this without UI importing @orvlet/services. */
export interface WorkbenchCouncilRuntimeClient {
  getWorkspaceSnapshot(scope: WorkbenchWorkspaceScope): Promise<WorkbenchHubSnapshotView>;
  subscribe(scope: WorkbenchWorkspaceScope, listener: (snapshot: WorkbenchHubSnapshotView) => void): () => void;
  evaluatePowerTelemetry?(scope: WorkbenchWorkspaceScope, input: PowerTelemetryInput): Promise<PowerBudgetDecision>;
  planFleetCapacity?(scope: WorkbenchWorkspaceScope, input: unknown): Promise<WorkbenchFleetPlanResult>;
  evaluateTerminalFidelity?(
    scope: WorkbenchWorkspaceScope,
    params: EvaluateWorkbenchTerminalFidelityParams,
  ): Promise<WorkbenchTerminalFidelitySnapshot>;
}

export interface WorkbenchPanelFeedOptions
  extends Omit<
    ZeroEgressAndSavingsHeaderProps,
    "selectedRateCardId" | "onSelectRateCard" | "customRateOverride" | "onCustomRateOverrideChange" | "className"
  > {
  readonly promptTurns?: readonly PromptTurnSnapshot[];
  readonly promptCacheSummary?: PromptCacheTimelineSummary;
  readonly promptCacheOptions?: PromptCacheInspectionOptions;
  readonly tableData?: StructuredChatTableData | null;
  readonly fleetCapacityInput?: WorkbenchFleetCapacityInput | unknown;
  readonly sidecarUmaGiB?: number;
  readonly presetModelId?: string;
  readonly webFetchCandidateUrl?: string;
}

export interface UseWorkbenchCouncilControllerOptions extends WorkbenchPanelFeedOptions {
  readonly workspace: WorkbenchWorkspaceScope;
  readonly runtimeClient?: WorkbenchCouncilRuntimeClient;
  readonly initialTab?: WorkbenchCouncilTabId;
  readonly initialOpen?: boolean;
  readonly initialTrajectoryStore?: TrajectoryStoreState;
  readonly initialReclaimState?: ComposerReclaimState;
  readonly initialPlainTextMode?: boolean;
  readonly initialRateCardId?: string;
  readonly initialCustomRateOverride?: CloudSavingsCustomRateOverride | null;
  readonly initialHarnessPresetId?: HarnessToolSurfacePresetId;
  readonly initialWebFetchStore?: WebFetchPermissionStore;
  readonly initialPowerDecision?: PowerBudgetDecision | null;
  readonly initialFleetPlan?: WorkbenchFleetPlanResult | null;
  readonly initialTerminalFidelity?: WorkbenchTerminalFidelitySnapshot | null;
  readonly activeConcurrencyLanes?: number;
  readonly powerSource?: PowerSource;
  readonly thermalState?: ThermalState;
  readonly onCopyTable?: (payload: { readonly format: ChatTableFormat; readonly text: string }) => void | Promise<void>;
  readonly onSelectHarnessPreset?: (
    presetId: HarnessToolSurfacePresetId,
    recommendation: HarnessPresetRecommendation,
  ) => void;
  readonly onRunAutonomousShell?: () => void;
  readonly nowMs?: () => number;
}

export interface WorkbenchCouncilController extends WorkbenchPanelFeedOptions {
  readonly workspaceKey: string;
  readonly activeTab: WorkbenchCouncilTabId;
  readonly isOpen: boolean;
  readonly setActiveTab: (tab: WorkbenchCouncilTabId) => void;
  readonly setIsOpen: (open: boolean) => void;
  readonly toggleOpen: () => void;
  readonly selectedCacheTurnIndex: number | undefined;
  readonly selectCacheTurn: (index: number, report: PromptCacheBreakReport) => void;
  readonly trajectoryStore: TrajectoryStoreState;
  readonly activeBranchId: string;
  readonly compareBranchId: string | null;
  readonly activeTurnId: string | undefined;
  readonly selectBranch: (branchId: string) => void;
  readonly selectCompareBranch: (branchId: string | null) => void;
  readonly scrubTurn: (turnId: string, branchId?: string) => void;
  readonly forkFromTurn: (input: ForkTrajectoryInput, nextStore?: TrajectoryStoreState) => TrajectoryStoreState;
  readonly rateCards: readonly CloudModelRateCard[];
  readonly selectedRateCardId: string;
  readonly selectRateCard: (rateCardId: string) => void;
  readonly customRateOverride: CloudSavingsCustomRateOverride | null;
  readonly setCustomRateOverride: (override: CloudSavingsCustomRateOverride | null) => void;
  readonly reclaimState: ComposerReclaimState;
  readonly lastReclaimResult: ReclaimEscapeResult | null;
  readonly plainTextMode: boolean;
  readonly setPlainTextMode: (plainText: boolean) => void;
  readonly updateDraft: (draft: ComposerDraft) => void;
  readonly removeAttachment: (attachmentId: string) => void;
  readonly handleReclaimResult: (result: ReclaimEscapeResult) => void;
  readonly triggerEscapeReclaim: () => ReclaimEscapeResult;
  readonly lastCopiedTable: { readonly format: ChatTableFormat; readonly text: string } | null;
  readonly handleCopyTable: (payload: { readonly format: ChatTableFormat; readonly text: string }) => Promise<void>;
  readonly fleetPlan: WorkbenchFleetPlanResult | null;
  readonly selectFleetAdditionalLane: (laneId: string, nextPlan: WorkbenchFleetPlanResult) => void;
  readonly harnessModelId: string;
  readonly selectedHarnessPresetId: HarnessToolSurfacePresetId | undefined;
  readonly selectHarnessPreset: (
    presetId: HarnessToolSurfacePresetId,
    recommendation: HarnessPresetRecommendation,
  ) => void;
  readonly quantCautionConfirmed: boolean;
  readonly setQuantCautionConfirmed: (confirmed: boolean) => void;
  readonly onRunAutonomousShell?: () => void;
  readonly webFetchStore: WebFetchPermissionStore;
  readonly setWebFetchStore: (nextStore: WebFetchPermissionStore) => void;
  readonly powerAndFleetStatus: WorkbenchPowerAndFleetStatus;
  readonly terminalFidelity: WorkbenchTerminalFidelitySnapshot | null;
  readonly activeModelId: string | null;
  readonly hubRevision: number;
  readonly refreshRuntimeSnapshot: () => Promise<void>;
  readonly evaluatePowerTelemetry: (input: PowerTelemetryInput) => Promise<PowerBudgetDecision>;
  readonly evaluateFleetCapacity: (input: unknown) => Promise<WorkbenchFleetPlanResult>;
  readonly evaluateTerminalFidelity: (
    params: EvaluateWorkbenchTerminalFidelityParams,
  ) => Promise<WorkbenchTerminalFidelitySnapshot>;
  readonly nowMs: () => number;
}

export function buildWorkbenchTerminalFidelitySnapshot(
  params: EvaluateWorkbenchTerminalFidelityParams,
): WorkbenchTerminalFidelitySnapshot {
  const { badge, reason } = classifyTerminalQuantizationFidelity(params.classificationInput);
  const rawBits =
    typeof params.classificationInput === "object" && params.classificationInput !== null
      ? (params.classificationInput as Record<string, unknown>).effectiveBitsPerWeight
      : undefined;
  const effectiveBitsPerWeight = typeof rawBits === "number" && Number.isFinite(rawBits) ? rawBits : undefined;
  const base = {
    ...(params.modelId?.trim() ? { modelId: params.modelId.trim() } : {}),
    ...(effectiveBitsPerWeight !== undefined ? { effectiveBitsPerWeight } : {}),
    badge,
    reason,
    autonomousShellMode: Boolean(params.autonomousShellMode),
  };
  if (badge === "unsafe_for_autonomous_shell") {
    const guidance =
      reason === "sub_three_bit_checkpoint"
        ? "Autonomous shell blocked: sub-3-bit quantization fails terminal fidelity guard."
        : "Autonomous shell blocked: checkpoint failed terminal fidelity guard.";
    return { ...base, autonomousShellAllowed: false, admissionDecision: "block", guidance };
  }
  if (badge === "caution") {
    return {
      ...base,
      autonomousShellAllowed: false,
      admissionDecision: "warn",
      guidance: "Unverified quantization fidelity: confirm shell actions interactively.",
    };
  }
  return {
    ...base,
    autonomousShellAllowed: true,
    admissionDecision: "allow",
    guidance: "Checkpoint passed terminal fidelity gates and is cleared for autonomous shell.",
  };
}
