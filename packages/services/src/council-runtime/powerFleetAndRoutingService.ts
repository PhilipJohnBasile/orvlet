// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Local Host Power-Budget Governor, Fleet Concurrency/SSD Wear Planner, Reasoning-Effort Router,
 * Live Local-Model Switcher, and Terminal Quantization Fidelity Guard service
 * (specs/council-r3-wave-c-desktop-shell-and-runtime-hub.md; rows #3406, #3391, #3392, #3388, #3394).
 */
import { resolveWorkspaceKey, type TraceId } from "@orvlet/shared";
import {
  DEFAULT_POWER_GOVERNOR_CONFIG, createInitialPowerGovernorState, evaluatePowerBudget, normalizePowerGovernorConfig,
  type BatteryFloorPolicy, type OvernightWindowPolicy, type PowerBudgetDecision, type PowerGovernorConfig,
  type PowerGovernorHysteresisState, type PowerTelemetryInput,
} from "@orvlet/shared/workbench/power-budget-governor";
import {
  evaluateSolvedTaskEfficiency, planFleetConcurrencyCapacity, routeTaskReasoningEffort, type ReasoningEffort,
} from "@orvlet/shared/wave-a/fleet-capacity-and-effort-router";
import { type LocalModelTarget } from "@orvlet/shared/wave-a/websearch-bridge-and-live-switch";
import {
  classifyTerminalQuantizationFidelity, evaluateTerminalQuantizationBakeOff, type TerminalFidelityBadge,
} from "@orvlet/shared/wave-a/quant-badges-holo4-and-vault";
import { createServiceDescriptor } from "#src/descriptors.js";
import { createServiceLogger, type ServiceLogger } from "#src/logger/serviceLogger.js";
import {
  createLiveModelAliasRouter, LiveModelAliasRouter,
  type AliasRouteScope, type LiveAliasRouteSummary, type LiveModelTurnBinding,
} from "#src/model-provider/liveModelAliasRouter.js";
import {
  createMacOsPowerThermalAdapter, type MacOsPowerThermalAdapter,
  type MacOsPowerThermalSample, type SamplePowerTelemetryParams,
} from "#src/system/macOsPowerThermalAdapter.js";
import type { WorkspaceScope } from "./sessionImportGuardService.js";

export type { ReasoningEffort, TerminalFidelityBadge };

export interface PowerGovernorConfigPatch {
  readonly batteryFloor?: Partial<BatteryFloorPolicy>;
  readonly overnightWindow?: Partial<OvernightWindowPolicy>;
}

export type FleetCapacityPlanResult = ReturnType<typeof planFleetConcurrencyCapacity>;
export type EffortRouteResult = ReturnType<typeof routeTaskReasoningEffort>;
export type SolvedTaskEfficiencyResult = ReturnType<typeof evaluateSolvedTaskEfficiency>;
export type TerminalBakeOffResult = ReturnType<typeof evaluateTerminalQuantizationBakeOff>;
export type { LiveModelTurnBinding };

export interface LiveModelRouteSummary {
  readonly alias: string;
  readonly modelId: string;
  readonly endpoint: string;
  readonly revision: number;
}

export interface ConfigureLocalModelRouteParams {
  readonly initial: LocalModelTarget;
  readonly alternatives?: readonly Pick<LocalModelTarget, "modelId" | "endpoint">[];
  readonly traceId?: TraceId;
}

export interface EvaluateTerminalFidelityParams {
  readonly modelId?: string;
  readonly classificationInput: unknown;
  readonly autonomousShellMode?: boolean;
  readonly traceId?: TraceId;
}

export interface TerminalFidelityAssessment {
  readonly modelId?: string;
  readonly effectiveBitsPerWeight?: number;
  readonly badge: TerminalFidelityBadge;
  readonly reason: string;
  readonly autonomousShellMode: boolean;
  readonly autonomousShellAllowed: boolean;
  readonly admissionDecision: "allow" | "warn" | "block";
  readonly guidance: string;
}

export interface PowerBudgetWorkspaceStatus {
  readonly config: PowerGovernorConfig;
  readonly hysteresis: PowerGovernorHysteresisState;
  readonly lastDecision: PowerBudgetDecision | null;
}

export interface PowerFleetRoutingWorkspaceSnapshot {
  readonly workspaceKey: string;
  readonly powerConfig: PowerGovernorConfig;
  readonly powerHysteresis: PowerGovernorHysteresisState;
  readonly lastPowerDecision: PowerBudgetDecision | null;
  readonly lastFleetPlan: FleetCapacityPlanResult | null;
  readonly lastEffortRoute: EffortRouteResult | null;
  readonly lastEfficiency: SolvedTaskEfficiencyResult | null;
  readonly activeModelRoute: LiveModelRouteSummary | null;
  readonly lastTerminalFidelity: TerminalFidelityAssessment | null;
}

export interface IPowerFleetAndRoutingService {
  readonly aliasRouter: LiveModelAliasRouter;
  configurePowerGovernor(scope: WorkspaceScope, patch: PowerGovernorConfigPatch, traceId?: TraceId): Promise<PowerGovernorConfig>;
  evaluatePowerTelemetry(scope: WorkspaceScope, input: PowerTelemetryInput, traceId?: TraceId): Promise<PowerBudgetDecision>;
  sampleAndEvaluatePowerTelemetry(scope: WorkspaceScope, params: SamplePowerTelemetryParams): Promise<{ readonly sample: MacOsPowerThermalSample; readonly decision: PowerBudgetDecision }>;
  getPowerBudgetStatus(scope: WorkspaceScope): Promise<PowerBudgetWorkspaceStatus>;
  planFleetCapacity(scope: WorkspaceScope, input: unknown, traceId?: TraceId): Promise<FleetCapacityPlanResult>;
  routeReasoningEffort(scope: WorkspaceScope, input: unknown, traceId?: TraceId): Promise<EffortRouteResult>;
  recordSolvedTaskEfficiency(scope: WorkspaceScope, attempts: unknown, traceId?: TraceId): Promise<SolvedTaskEfficiencyResult>;
  configureLocalModelRoute(scope: AliasRouteScope, params: ConfigureLocalModelRouteParams): Promise<LiveModelRouteSummary>;
  beginLocalModelTurn(scope: AliasRouteScope, alias?: string): Promise<LiveModelTurnBinding>;
  switchLocalModel(scope: AliasRouteScope, target: LocalModelTarget, expectedRevision: number, traceId?: TraceId): Promise<LiveModelRouteSummary>;
  getLocalModelRouteSummary(scope: AliasRouteScope): Promise<LiveModelRouteSummary | null>;
  evaluateTerminalFidelity(scope: WorkspaceScope, params: EvaluateTerminalFidelityParams): Promise<TerminalFidelityAssessment>;
  evaluateQuantizationBakeOff(input: unknown): Promise<TerminalBakeOffResult>;
  getWorkspaceSnapshot(scope: WorkspaceScope): Promise<PowerFleetRoutingWorkspaceSnapshot>;
  resetWorkspace(scope: WorkspaceScope): Promise<boolean>;
  dispose(): void;
}

export const IPowerFleetAndRoutingService = createServiceDescriptor<IPowerFleetAndRoutingService>(
  "council:power-fleet-and-routing",
);

export interface PowerFleetAndRoutingServiceOptions {
  readonly defaultPowerConfig?: PowerGovernorConfigPatch;
  readonly aliasRouter?: LiveModelAliasRouter;
  readonly powerThermalAdapter?: MacOsPowerThermalAdapter;
  readonly logger?: ServiceLogger;
}

interface WorkspaceRoutingState {
  powerConfig: PowerGovernorConfig;
  powerHysteresis: PowerGovernorHysteresisState;
  lastPowerDecision: PowerBudgetDecision | null;
  lastFleetPlan: FleetCapacityPlanResult | null;
  lastEffortRoute: EffortRouteResult | null;
  lastEfficiency: SolvedTaskEfficiencyResult | null;
  activeModelRoute: LiveModelRouteSummary | null;
  lastTerminalFidelity: TerminalFidelityAssessment | null;
}

function toRpcRouteSummary(summary: LiveAliasRouteSummary): LiveModelRouteSummary {
  return Object.freeze({
    alias: summary.alias,
    modelId: summary.modelId,
    endpoint: summary.endpoint,
    revision: summary.revision,
  });
}

function extractEffectiveBitsPerWeight(input: unknown): number | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const raw = (input as Record<string, unknown>).effectiveBitsPerWeight;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}

function buildTerminalFidelityAssessment(params: EvaluateTerminalFidelityParams): TerminalFidelityAssessment {
  const classified = classifyTerminalQuantizationFidelity(params.classificationInput);
  const autonomousShellMode = Boolean(params.autonomousShellMode);
  const effectiveBitsPerWeight = extractEffectiveBitsPerWeight(params.classificationInput);
  const base = {
    ...(params.modelId?.trim() ? { modelId: params.modelId.trim() } : {}),
    ...(effectiveBitsPerWeight !== undefined ? { effectiveBitsPerWeight } : {}),
    badge: classified.badge,
    reason: classified.reason,
    autonomousShellMode,
  };

  if (classified.badge === "unsafe_for_autonomous_shell") {
    const guidance =
      classified.reason === "sub_three_bit_checkpoint"
        ? "Autonomous shell blocked: sub-3-bit quantization fails terminal fidelity guard."
        : classified.reason === "unsafe_shell_outcome_observed"
          ? "Autonomous shell blocked: unsafe shell outcome observed in fidelity evidence."
          : "Autonomous shell blocked: quantization fidelity metadata is invalid.";
    return { ...base, autonomousShellAllowed: false, admissionDecision: "block", guidance };
  }
  if (classified.badge === "caution") {
    const guidance =
      classified.reason === "unverified_quantization_fidelity"
        ? "Unverified quantization fidelity: confirm shell actions interactively."
        : "Terminal fidelity threshold not met: autonomous shell remains withheld.";
    return { ...base, autonomousShellAllowed: false, admissionDecision: "warn", guidance };
  }
  return {
    ...base,
    autonomousShellAllowed: true,
    admissionDecision: "allow",
    guidance: "Checkpoint passed terminal fidelity gates and is cleared for autonomous shell.",
  };
}

export class PowerFleetAndRoutingService implements IPowerFleetAndRoutingService {
  readonly aliasRouter: LiveModelAliasRouter;
  private readonly workspaces = new Map<string, WorkspaceRoutingState>();
  private readonly defaultPowerConfig: PowerGovernorConfig;
  private readonly ownsAliasRouter: boolean;
  private readonly powerThermalAdapter: MacOsPowerThermalAdapter;
  private readonly logger: ServiceLogger;

  constructor(options: PowerFleetAndRoutingServiceOptions = {}) {
    this.defaultPowerConfig = options.defaultPowerConfig
      ? normalizePowerGovernorConfig(options.defaultPowerConfig)
      : DEFAULT_POWER_GOVERNOR_CONFIG;
    this.logger = options.logger ?? createServiceLogger("PowerFleetAndRoutingService");
    this.ownsAliasRouter = !options.aliasRouter;
    this.aliasRouter = options.aliasRouter ?? createLiveModelAliasRouter({ logger: this.logger });
    this.powerThermalAdapter = options.powerThermalAdapter ?? createMacOsPowerThermalAdapter({ logger: this.logger });
  }

  async configurePowerGovernor(scope: WorkspaceScope, patch: PowerGovernorConfigPatch, traceId?: TraceId): Promise<PowerGovernorConfig> {
    const workspaceKey = resolveWorkspaceKey(scope);
    const state = this.getOrCreateWorkspace(workspaceKey);
    const nextConfig = normalizePowerGovernorConfig({
      batteryFloor: { ...state.powerConfig.batteryFloor, ...patch.batteryFloor },
      overnightWindow: { ...state.powerConfig.overnightWindow, ...patch.overnightWindow },
    });
    state.powerConfig = nextConfig;
    this.logger.info(
      traceId,
      `Power governor config '${workspaceKey}': pause<=${nextConfig.batteryFloor.pauseAtOrBelowPercent}%, resume>=${nextConfig.batteryFloor.resumeAtOrAbovePercent}%, window=${nextConfig.overnightWindow.startHour}-${nextConfig.overnightWindow.endHour}`,
    );
    return nextConfig;
  }

  async evaluatePowerTelemetry(scope: WorkspaceScope, input: PowerTelemetryInput, traceId?: TraceId): Promise<PowerBudgetDecision> {
    const workspaceKey = resolveWorkspaceKey(scope);
    const state = this.getOrCreateWorkspace(workspaceKey);
    const prevMode = state.powerHysteresis.lastMode;
    const decision = evaluatePowerBudget(input, state.powerHysteresis, state.powerConfig);
    state.powerHysteresis = decision.nextState;
    state.lastPowerDecision = decision;

    if (decision.mode !== prevMode || decision.mode === "paused") {
      const logFn = decision.mode === "paused" ? this.logger.warn : this.logger.info;
      logFn(
        traceId,
        `Power budget '${workspaceKey}': mode=${decision.mode}, tier=${decision.recommendedModelTier}, lanes=${decision.maxConcurrency}, capW=${decision.quietFanPowerCapWatts}${decision.pauseReason ? `, reason=${decision.pauseReason}` : ""}`,
      );
    }
    return decision;
  }

  async sampleAndEvaluatePowerTelemetry(
    scope: WorkspaceScope,
    params: SamplePowerTelemetryParams,
  ): Promise<{ readonly sample: MacOsPowerThermalSample; readonly decision: PowerBudgetDecision }> {
    const sample = await this.powerThermalAdapter.sample(params);
    const decision = await this.evaluatePowerTelemetry(scope, sample.telemetry, params.traceId);
    return Object.freeze({ sample, decision });
  }

  async getPowerBudgetStatus(scope: WorkspaceScope): Promise<PowerBudgetWorkspaceStatus> {
    const state = this.workspaces.get(resolveWorkspaceKey(scope));
    return {
      config: state?.powerConfig ?? this.defaultPowerConfig,
      hysteresis: state?.powerHysteresis ?? createInitialPowerGovernorState(),
      lastDecision: state?.lastPowerDecision ?? null,
    };
  }

  async planFleetCapacity(scope: WorkspaceScope, input: unknown, traceId?: TraceId): Promise<FleetCapacityPlanResult> {
    const workspaceKey = resolveWorkspaceKey(scope);
    const state = this.getOrCreateWorkspace(workspaceKey);
    const plan = planFleetConcurrencyCapacity(input);
    state.lastFleetPlan = plan;
    if (plan.ok) {
      const logFn = plan.verdict === "red" ? this.logger.warn : this.logger.info;
      logFn(traceId, `Fleet capacity '${workspaceKey}': verdict=${plan.verdict}, headroomGiB=${plan.headroomGiB.toFixed(2)}, ssd=${plan.ssd.verdict}, maxSafe=${plan.maxSafeConcurrentSessions}`);
    } else {
      this.logger.warn(traceId, `Fleet capacity refused for '${workspaceKey}' (code=${plan.code})`);
    }
    return plan;
  }

  async routeReasoningEffort(scope: WorkspaceScope, input: unknown, traceId?: TraceId): Promise<EffortRouteResult> {
    const workspaceKey = resolveWorkspaceKey(scope);
    const state = this.getOrCreateWorkspace(workspaceKey);
    const route = routeTaskReasoningEffort(input);
    state.lastEffortRoute = route;
    if (route.ok) {
      this.logger.info(traceId, `Effort route '${workspaceKey}': effort=${route.effort}, estMs=${route.estimatedMs}, loopCD=${route.loopCD}`);
    } else {
      this.logger.warn(traceId, `Effort route refused for '${workspaceKey}' (code=${route.code})`);
    }
    return route;
  }

  async recordSolvedTaskEfficiency(scope: WorkspaceScope, attempts: unknown, traceId?: TraceId): Promise<SolvedTaskEfficiencyResult> {
    const workspaceKey = resolveWorkspaceKey(scope);
    const state = this.getOrCreateWorkspace(workspaceKey);
    const summary = evaluateSolvedTaskEfficiency(attempts);
    state.lastEfficiency = summary;
    if (summary.ok) {
      this.logger.info(traceId, `Efficiency '${workspaceKey}': solved=${summary.solved}/${summary.attempted}, tokensPerSolved=${summary.tokensPerSolvedTask ?? "n/a"}`);
    } else {
      this.logger.warn(traceId, `Efficiency refused for '${workspaceKey}' (code=${summary.code})`);
    }
    return summary;
  }

  async configureLocalModelRoute(scope: AliasRouteScope, params: ConfigureLocalModelRouteParams): Promise<LiveModelRouteSummary> {
    const workspaceKey = resolveWorkspaceKey(scope);
    const state = this.getOrCreateWorkspace(workspaceKey);
    const routed = await this.aliasRouter.configureRoute(scope, params);
    const summary = toRpcRouteSummary(routed);
    state.activeModelRoute = summary;
    return summary;
  }

  async beginLocalModelTurn(scope: AliasRouteScope, alias?: string): Promise<LiveModelTurnBinding> {
    return this.aliasRouter.beginTurn(scope, alias);
  }

  async switchLocalModel(scope: AliasRouteScope, target: LocalModelTarget, expectedRevision: number, traceId?: TraceId): Promise<LiveModelRouteSummary> {
    const workspaceKey = resolveWorkspaceKey(scope);
    const state = this.getOrCreateWorkspace(workspaceKey);
    const routed = await this.aliasRouter.switchModel(scope, {
      target,
      expectedRevision,
      ...(traceId !== undefined ? { traceId } : {}),
    });
    const summary = toRpcRouteSummary(routed);
    state.activeModelRoute = summary;
    return summary;
  }

  async getLocalModelRouteSummary(scope: AliasRouteScope): Promise<LiveModelRouteSummary | null> {
    const routed = await this.aliasRouter.getSummary(scope);
    return routed ? toRpcRouteSummary(routed) : null;
  }

  async evaluateTerminalFidelity(scope: WorkspaceScope, params: EvaluateTerminalFidelityParams): Promise<TerminalFidelityAssessment> {
    const workspaceKey = resolveWorkspaceKey(scope);
    const state = this.getOrCreateWorkspace(workspaceKey);
    const assessment = Object.freeze(buildTerminalFidelityAssessment(params));
    state.lastTerminalFidelity = assessment;
    const logFn = assessment.admissionDecision === "block" ? this.logger.warn : this.logger.info;
    logFn(params.traceId, `Terminal fidelity '${workspaceKey}': badge=${assessment.badge}, reason=${assessment.reason}, admission=${assessment.admissionDecision}, autonomousShell=${assessment.autonomousShellMode}`);
    return assessment;
  }

  async evaluateQuantizationBakeOff(input: unknown): Promise<TerminalBakeOffResult> {
    return evaluateTerminalQuantizationBakeOff(input);
  }

  async getWorkspaceSnapshot(scope: WorkspaceScope): Promise<PowerFleetRoutingWorkspaceSnapshot> {
    const workspaceKey = resolveWorkspaceKey(scope);
    const state = this.workspaces.get(workspaceKey);
    return Object.freeze({
      workspaceKey,
      powerConfig: state?.powerConfig ?? this.defaultPowerConfig,
      powerHysteresis: state?.powerHysteresis ?? createInitialPowerGovernorState(),
      lastPowerDecision: state?.lastPowerDecision ?? null,
      lastFleetPlan: state?.lastFleetPlan ?? null,
      lastEffortRoute: state?.lastEffortRoute ?? null,
      lastEfficiency: state?.lastEfficiency ?? null,
      activeModelRoute: state?.activeModelRoute ?? null,
      lastTerminalFidelity: state?.lastTerminalFidelity ?? null,
    });
  }

  async resetWorkspace(scope: WorkspaceScope): Promise<boolean> {
    await this.aliasRouter.resetRoute(scope);
    return this.workspaces.delete(resolveWorkspaceKey(scope));
  }

  dispose(): void {
    this.workspaces.clear();
    if (this.ownsAliasRouter) {
      this.aliasRouter.dispose();
    }
  }

  private getOrCreateWorkspace(workspaceKey: string): WorkspaceRoutingState {
    let state = this.workspaces.get(workspaceKey);
    if (!state) {
      state = {
        powerConfig: this.defaultPowerConfig,
        powerHysteresis: createInitialPowerGovernorState(),
        lastPowerDecision: null,
        lastFleetPlan: null,
        lastEffortRoute: null,
        lastEfficiency: null,
        activeModelRoute: null,
        lastTerminalFidelity: null,
      };
      this.workspaces.set(workspaceKey, state);
    }
    return state;
  }
}

export function createPowerFleetAndRoutingService(
  options: PowerFleetAndRoutingServiceOptions = {},
): PowerFleetAndRoutingService {
  return new PowerFleetAndRoutingService(options);
}
