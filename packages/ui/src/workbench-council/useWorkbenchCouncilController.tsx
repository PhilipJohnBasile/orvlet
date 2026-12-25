// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Workspace-scoped workbench council controller hook and thin structural client-adapter
 * interface (specs/council-r3-wave-c-desktop-shell-and-runtime-hub.md).
 * Imports only React and pure browser-safe @orvlet/shared contracts — zero @orvlet/services imports.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { resolveWorkspaceKey } from "@orvlet/shared/workspace-key";
import type { PromptCacheBreakReport } from "@orvlet/shared/workbench/prompt-cache-inspector";
import { forkTrajectoryAtTurn, type ForkTrajectoryInput, type TrajectoryStoreState } from "@orvlet/shared/workbench/trajectory-time-travel";
import {
  CUSTOM_CLOUD_RATE_CARD_ID,
  DEFAULT_CLOUD_REFERENCE_RATE_CARDS,
  type CloudSavingsCustomRateOverride,
} from "@orvlet/shared/workbench/zero-egress-and-savings";
import { writePersistedCloudSavingsPricing } from "./cloudSavingsPricingStorage.js";
import { writePersistedHarnessPreset } from "./harnessPresetStorage.js";
import {
  reclaimComposerOnEscape,
  updateComposerDraft,
  type ChatTableFormat,
  type ComposerDraft,
  type ReclaimEscapeResult,
  type WebFetchPermissionStore,
} from "@orvlet/shared/workbench/composer-reclaim-and-scoping";
import { evaluatePowerBudget, type PowerBudgetDecision, type PowerTelemetryInput } from "@orvlet/shared/workbench/power-budget-governor";
import { planFleetConcurrencyCapacity } from "@orvlet/shared/wave-a/fleet-capacity-and-effort-router";
import type {
  HarnessPresetRecommendation,
  HarnessToolSurfacePresetId,
} from "@orvlet/shared/cli-and-ops/harness-presets-and-telemetry";
import {
  createInitialWorkspaceSlice,
  derivePowerAndFleetStatus,
  fidelityFingerprint,
  type WorkbenchWorkspaceSlice,
} from "./workbenchCouncilState.js";
import {
  WORKBENCH_COUNCIL_TABS,
  buildWorkbenchTerminalFidelitySnapshot,
  type EvaluateWorkbenchTerminalFidelityParams,
  type UseWorkbenchCouncilControllerOptions,
  type WorkbenchCouncilController,
  type WorkbenchCouncilRuntimeClient,
  type WorkbenchCouncilTabId,
  type WorkbenchFleetCapacityInput,
  type WorkbenchFleetPlanResult,
  type WorkbenchHubSnapshotView,
  type WorkbenchPanelFeedOptions,
  type WorkbenchPowerAndFleetStatus,
  type WorkbenchTerminalFidelitySnapshot,
  type WorkbenchWorkspaceScope,
} from "./workbenchCouncilTypes.js";

export {
  WORKBENCH_COUNCIL_TABS,
  buildWorkbenchTerminalFidelitySnapshot,
  type EvaluateWorkbenchTerminalFidelityParams,
  type UseWorkbenchCouncilControllerOptions,
  type WorkbenchCouncilController,
  type WorkbenchCouncilRuntimeClient,
  type WorkbenchCouncilTabId,
  type WorkbenchFleetCapacityInput,
  type WorkbenchFleetPlanResult,
  type WorkbenchHubSnapshotView,
  type WorkbenchPanelFeedOptions,
  type WorkbenchPowerAndFleetStatus,
  type WorkbenchTerminalFidelitySnapshot,
  type WorkbenchWorkspaceScope,
};

export function useWorkbenchCouncilController(options: UseWorkbenchCouncilControllerOptions): WorkbenchCouncilController {
  const workspaceKey = resolveWorkspaceKey(options.workspace);
  const { workspacePath, workspaceIdentity } = options.workspace;
  const workspaceScope = useMemo<WorkbenchWorkspaceScope>(
    () => (workspaceIdentity !== undefined ? { workspacePath, workspaceIdentity } : { workspacePath }),
    [workspacePath, workspaceIdentity],
  );
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const [slices, setSlices] = useState<Readonly<Record<string, WorkbenchWorkspaceSlice>>>(() => ({
    [workspaceKey]: createInitialWorkspaceSlice(options),
  }));
  const currentSlice = slices[workspaceKey] ?? createInitialWorkspaceSlice(options);
  const currentSliceRef = useRef(currentSlice);
  currentSliceRef.current = currentSlice;

  const updateSlice = useCallback(
    (updater: (prev: WorkbenchWorkspaceSlice) => WorkbenchWorkspaceSlice, targetKey = workspaceKey) => {
      setSlices((prevMap) => {
        const prev = prevMap[targetKey] ?? createInitialWorkspaceSlice(optionsRef.current);
        const next = updater(prev);
        return next === prev ? prevMap : { ...prevMap, [targetKey]: next };
      });
    },
    [workspaceKey],
  );

  const applyHubSnapshot = useCallback(
    (snapshot: WorkbenchHubSnapshotView, expectedKey: string) => {
      if (snapshot.workspaceKey !== expectedKey) return;
      updateSlice((prev) => {
        if (snapshot.revision < prev.hubRevision) return prev;
        const nextFidelity = snapshot.powerAndFleet.lastTerminalFidelity ?? prev.terminalFidelity;
        const fidelityChanged = fidelityFingerprint(nextFidelity) !== fidelityFingerprint(prev.terminalFidelity);
        return {
          ...prev,
          hubRevision: snapshot.revision,
          powerDecision: snapshot.powerAndFleet.lastPowerDecision ?? prev.powerDecision,
          powerHysteresis: snapshot.powerAndFleet.lastPowerDecision?.nextState ?? prev.powerHysteresis,
          fleetPlan: snapshot.powerAndFleet.lastFleetPlan ?? prev.fleetPlan,
          terminalFidelity: nextFidelity,
          quantCautionConfirmed: fidelityChanged ? false : prev.quantCautionConfirmed,
          activeModelId: snapshot.powerAndFleet.activeModelRoute?.modelId ?? prev.activeModelId,
          ...(snapshot.powerSample ? { powerSource: snapshot.powerSample.powerSource, thermalState: snapshot.powerSample.thermalState } : {}),
        };
      }, expectedKey);
    },
    [updateSlice],
  );

  useEffect(() => {
    const client = options.runtimeClient;
    if (!client) return;
    let active = true;
    const unsubscribe = client.subscribe(workspaceScope, (snapshot) => {
      if (active) applyHubSnapshot(snapshot, workspaceKey);
    });
    void client
      .getWorkspaceSnapshot(workspaceScope)
      .then((snapshot) => { if (active) applyHubSnapshot(snapshot, workspaceKey); })
      .catch(() => undefined);
    return () => { active = false; unsubscribe(); };
  }, [options.runtimeClient, workspaceScope, workspaceKey, applyHubSnapshot]);

  const setActiveTab = useCallback((tab: WorkbenchCouncilTabId) => updateSlice((prev) => ({ ...prev, activeTab: tab })), [updateSlice]);
  const setIsOpen = useCallback((open: boolean) => updateSlice((prev) => ({ ...prev, isOpen: open })), [updateSlice]);
  const toggleOpen = useCallback(() => updateSlice((prev) => ({ ...prev, isOpen: !prev.isOpen })), [updateSlice]);
  const selectCacheTurn = useCallback(
    (index: number, report: PromptCacheBreakReport) =>
      updateSlice((prev) => ({ ...prev, selectedCacheTurnIndex: index, lastSelectedCacheReport: report })),
    [updateSlice],
  );
  const selectBranch = useCallback(
    (branchId: string) =>
      updateSlice((prev) => {
        const branch = prev.trajectoryStore.branches[branchId];
        return branch ? { ...prev, activeBranchId: branchId, activeTurnId: branch.headTurnId ?? undefined } : prev;
      }),
    [updateSlice],
  );
  const selectCompareBranch = useCallback(
    (branchId: string | null) => updateSlice((prev) => ({ ...prev, compareBranchId: branchId })),
    [updateSlice],
  );
  const scrubTurn = useCallback(
    (turnId: string, branchId?: string) =>
      updateSlice((prev) => ({
        ...prev,
        ...(branchId && prev.trajectoryStore.branches[branchId] ? { activeBranchId: branchId } : {}),
        activeTurnId: turnId,
      })),
    [updateSlice],
  );
  const forkFromTurn = useCallback(
    (input: ForkTrajectoryInput, providedNextStore?: TrajectoryStoreState): TrajectoryStoreState => {
      const computed = providedNextStore ?? forkTrajectoryAtTurn(currentSliceRef.current.trajectoryStore, input);
      updateSlice((prev) => ({
        ...prev,
        trajectoryStore: providedNextStore ?? forkTrajectoryAtTurn(prev.trajectoryStore, input),
        compareBranchId: prev.compareBranchId ?? input.newBranchId,
      }));
      return computed;
    },
    [updateSlice],
  );
  const selectRateCard = useCallback(
    (rateCardId: string) =>
      updateSlice((prev) => {
        const nextOverride = rateCardId === CUSTOM_CLOUD_RATE_CARD_ID ? prev.customRateOverride : null;
        writePersistedCloudSavingsPricing(workspaceKey, {
          selectedRateCardId: rateCardId,
          customRateOverride: nextOverride,
        });
        return { ...prev, selectedRateCardId: rateCardId, customRateOverride: nextOverride };
      }),
    [updateSlice, workspaceKey],
  );
  const setCustomRateOverride = useCallback(
    (override: CloudSavingsCustomRateOverride | null) =>
      updateSlice((prev) => {
        const nextSelectedRateCardId = override
          ? CUSTOM_CLOUD_RATE_CARD_ID
          : prev.selectedRateCardId === CUSTOM_CLOUD_RATE_CARD_ID
            ? (optionsRef.current.rateCards?.[0]?.id ?? DEFAULT_CLOUD_REFERENCE_RATE_CARDS[0]!.id)
            : prev.selectedRateCardId;
        writePersistedCloudSavingsPricing(workspaceKey, {
          selectedRateCardId: nextSelectedRateCardId,
          customRateOverride: override,
        });
        return {
          ...prev,
          selectedRateCardId: nextSelectedRateCardId,
          customRateOverride: override,
        };
      }),
    [updateSlice, workspaceKey],
  );
  const selectHarnessPreset = useCallback(
    (presetId: HarnessToolSurfacePresetId, recommendation: HarnessPresetRecommendation) => {
      writePersistedHarnessPreset(workspaceKey, presetId);
      updateSlice((prev) => ({ ...prev, selectedHarnessPresetId: presetId }));
      optionsRef.current.onSelectHarnessPreset?.(presetId, recommendation);
    },
    [updateSlice, workspaceKey],
  );
  const selectFleetAdditionalLane = useCallback(
    (_laneId: string, nextPlan: WorkbenchFleetPlanResult) => updateSlice((prev) => ({ ...prev, fleetPlan: nextPlan })),
    [updateSlice],
  );
  const setQuantCautionConfirmed = useCallback((confirmed: boolean) => updateSlice((prev) => ({ ...prev, quantCautionConfirmed: confirmed })), [updateSlice]);
  const setWebFetchStore = useCallback((nextStore: WebFetchPermissionStore) => updateSlice((prev) => ({ ...prev, webFetchStore: nextStore })), [updateSlice]);
  const setPlainTextMode = useCallback((plainText: boolean) => updateSlice((prev) => ({ ...prev, plainTextMode: plainText })), [updateSlice]);
  const updateDraft = useCallback(
    (draft: ComposerDraft) => updateSlice((prev) => ({ ...prev, reclaimState: updateComposerDraft(prev.reclaimState, draft) })),
    [updateSlice],
  );
  const removeAttachment = useCallback(
    (attachmentId: string) =>
      updateSlice((prev) => ({
        ...prev,
        reclaimState: updateComposerDraft(prev.reclaimState, {
          ...prev.reclaimState.draft,
          attachments: prev.reclaimState.draft.attachments.filter((item) => item.id !== attachmentId),
        }),
      })),
    [updateSlice],
  );
  const handleReclaimResult = useCallback(
    (result: ReclaimEscapeResult) => updateSlice((prev) => ({ ...prev, reclaimState: result.state, lastReclaimResult: result })),
    [updateSlice],
  );
  const triggerEscapeReclaim = useCallback((): ReclaimEscapeResult => {
    const result = reclaimComposerOnEscape(currentSliceRef.current.reclaimState);
    updateSlice((prev) => ({ ...prev, reclaimState: result.state, lastReclaimResult: result }));
    return result;
  }, [updateSlice]);
  const handleCopyTable = useCallback(
    async (payload: { readonly format: ChatTableFormat; readonly text: string }) => {
      updateSlice((prev) => ({ ...prev, lastCopiedTable: payload }));
      await optionsRef.current.onCopyTable?.(payload);
    },
    [updateSlice],
  );
  const refreshRuntimeSnapshot = useCallback(async () => {
    const client = optionsRef.current.runtimeClient;
    if (client) applyHubSnapshot(await client.getWorkspaceSnapshot(workspaceScope), workspaceKey);
  }, [workspaceScope, workspaceKey, applyHubSnapshot]);
  const evaluatePower = useCallback(
    async (input: PowerTelemetryInput): Promise<PowerBudgetDecision> => {
      const client = optionsRef.current.runtimeClient;
      const decision = client?.evaluatePowerTelemetry
        ? await client.evaluatePowerTelemetry(workspaceScope, input)
        : evaluatePowerBudget(input, currentSliceRef.current.powerHysteresis);
      updateSlice((prev) => ({
        ...prev, powerDecision: decision, powerHysteresis: decision.nextState,
        powerSource: input.powerSource, thermalState: input.thermalState,
      }));
      return decision;
    },
    [workspaceScope, updateSlice],
  );
  const evaluateFleet = useCallback(
    async (input: unknown): Promise<WorkbenchFleetPlanResult> => {
      const client = optionsRef.current.runtimeClient;
      const plan = client?.planFleetCapacity
        ? await client.planFleetCapacity(workspaceScope, input)
        : planFleetConcurrencyCapacity(input);
      updateSlice((prev) => ({ ...prev, fleetPlan: plan }));
      return plan;
    },
    [workspaceScope, updateSlice],
  );
  const evaluateFidelity = useCallback(
    async (params: EvaluateWorkbenchTerminalFidelityParams): Promise<WorkbenchTerminalFidelitySnapshot> => {
      const client = optionsRef.current.runtimeClient;
      const assessment = client?.evaluateTerminalFidelity
        ? await client.evaluateTerminalFidelity(workspaceScope, params)
        : buildWorkbenchTerminalFidelitySnapshot(params);
      updateSlice((prev) => {
        const changed = fidelityFingerprint(assessment) !== fidelityFingerprint(prev.terminalFidelity);
        return { ...prev, terminalFidelity: assessment, quantCautionConfirmed: changed ? false : prev.quantCautionConfirmed };
      });
      return assessment;
    },
    [workspaceScope, updateSlice],
  );

  const powerAndFleetStatus = useMemo<WorkbenchPowerAndFleetStatus>(
    () => derivePowerAndFleetStatus(currentSlice, {
      activeConcurrencyLanes: options.activeConcurrencyLanes,
      powerSource: options.powerSource,
      thermalState: options.thermalState,
    }),
    [currentSlice, options.activeConcurrencyLanes, options.powerSource, options.thermalState],
  );

  return {
    workspaceKey, activeTab: currentSlice.activeTab, isOpen: currentSlice.isOpen, setActiveTab, setIsOpen, toggleOpen,
    promptTurns: options.promptTurns, promptCacheSummary: options.promptCacheSummary, promptCacheOptions: options.promptCacheOptions,
    selectedCacheTurnIndex: currentSlice.selectedCacheTurnIndex, selectCacheTurn,
    trajectoryStore: currentSlice.trajectoryStore, activeBranchId: currentSlice.activeBranchId, compareBranchId: currentSlice.compareBranchId,
    activeTurnId: currentSlice.activeTurnId, selectBranch, selectCompareBranch, scrubTurn, forkFromTurn,
    egressInput: options.egressInput, egressReport: options.egressReport, savingsReport: options.savingsReport,
    tokenSamples: options.tokenSamples, activeSessionId: options.activeSessionId, rateCards: options.rateCards ?? DEFAULT_CLOUD_REFERENCE_RATE_CARDS,
    selectedRateCardId: currentSlice.selectedRateCardId, selectRateCard,
    customRateOverride: currentSlice.customRateOverride, setCustomRateOverride, refusalTaxonomy: options.refusalTaxonomy,
    telemetryReport: options.telemetryReport, telemetryTurns: options.telemetryTurns,
    telemetryPresetId: options.telemetryPresetId ?? currentSlice.selectedHarnessPresetId,
    fleetCapacityInput: options.fleetCapacityInput, sidecarUmaGiB: options.sidecarUmaGiB, fleetPlan: currentSlice.fleetPlan,
    selectFleetAdditionalLane, presetModelId: options.presetModelId, harnessModelId: currentSlice.activeModelId ?? options.presetModelId ?? "qwen3-32b",
    selectedHarnessPresetId: currentSlice.selectedHarnessPresetId, selectHarnessPreset, quantCautionConfirmed: currentSlice.quantCautionConfirmed,
    setQuantCautionConfirmed, onRunAutonomousShell: options.onRunAutonomousShell, webFetchCandidateUrl: options.webFetchCandidateUrl,
    webFetchStore: currentSlice.webFetchStore, setWebFetchStore, reclaimState: currentSlice.reclaimState,
    lastReclaimResult: currentSlice.lastReclaimResult, plainTextMode: currentSlice.plainTextMode, setPlainTextMode,
    updateDraft, removeAttachment, handleReclaimResult, triggerEscapeReclaim, tableData: options.tableData ?? null,
    lastCopiedTable: currentSlice.lastCopiedTable, handleCopyTable, powerAndFleetStatus, terminalFidelity: currentSlice.terminalFidelity,
    activeModelId: currentSlice.activeModelId, hubRevision: currentSlice.hubRevision, refreshRuntimeSnapshot,
    evaluatePowerTelemetry: evaluatePower, evaluateFleetCapacity: evaluateFleet, evaluateTerminalFidelity: evaluateFidelity,
    nowMs: options.nowMs ?? (() => Date.now()),
  };
}

const WorkbenchCouncilContext = createContext<WorkbenchCouncilController | null>(null);

export function WorkbenchCouncilControllerProvider({
  controller,
  children,
}: {
  readonly controller: WorkbenchCouncilController;
  readonly children: ReactNode;
}) {
  return <WorkbenchCouncilContext.Provider value={controller}>{children}</WorkbenchCouncilContext.Provider>;
}

export function useWorkbenchCouncilContext(): WorkbenchCouncilController {
  const ctx = useContext(WorkbenchCouncilContext);
  if (!ctx) throw new Error("useWorkbenchCouncilContext must be used inside WorkbenchCouncilControllerProvider.");
  return ctx;
}
