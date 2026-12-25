// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/** Single-owner Local Host stdio runtime composing CouncilRuntimeHub + NativeRetrievalBridgeService (specs/council-r5-track1-localhost-and-shell-wiring.md). */
import { createServiceDescriptor } from "@orvlet/services";
import {
  createCouncilRuntimeHub,
  type ConfigureLocalModelRouteParams, type CouncilRuntimeHub, type CouncilRuntimeHubOptions,
  type CouncilWorkspaceSnapshot, type EffortRouteResult, type EvaluateTerminalFidelityParams,
  type FilterChildSpawnEnvRequest, type FilterChildSpawnEnvResponse, type FleetCapacityPlanResult,
  type ImportExternalSessionRequest, type ImportExternalSessionResponse, type LiveModelRouteSummary,
  type LiveModelTurnBinding, type PowerGovernorConfigPatch, type SolvedTaskEfficiencyResult,
  type SubagentTeardownCallback, type SubagentTripNotification, type TerminalFidelityAssessment, type WorkspaceScope,
} from "@orvlet/services/council-runtime";
import { createServiceLogger, type ServiceLogger } from "@orvlet/services/logger/serviceLogger";
import {
  NativeRetrievalBridgeService, NativeRetrievalError, TIER2_INDEX_SCHEMA_VERSION,
  type AssembleTier1FimRequest, type AssembleTier1FimResponse, type RetrievalWorkspaceScope,
  type Tier1FimAdapter, type Tier2LocateRequest, type Tier2LocateResponse, type Tier2LocatorAdapter,
} from "@orvlet/services/retrieval/nativeRetrievalBridgeService";
import { resolveWorkspaceKey, type TraceId } from "@orvlet/shared";
import type { SubagentCircuitDecision, SubagentCircuitEvent, SubagentCircuitLimits } from "@orvlet/shared/subagent-circuit-breaker";
import type { LocalModelTarget } from "@orvlet/shared/wave-a/websearch-bridge-and-live-switch";
import type { PowerBudgetDecision, PowerTelemetryInput } from "@orvlet/shared/workbench/power-budget-governor";

const DEFAULT_SUBAGENT_LIMITS: Readonly<SubagentCircuitLimits> = Object.freeze({
  maxTurns: 25, maxTokens: 250_000, maxWallClockMs: 15 * 60_000, repeatedFailureLimit: 3, failureWindow: 6,
});

export interface CouncilHostWorkspaceScope extends RetrievalWorkspaceScope { readonly workspacePath: string; readonly workspaceIdentity?: string; readonly remoteSessionId?: string }
export interface RegisterSubagentTeardownParams extends WorkspaceScope { readonly subagentRunId: string; readonly teardown: SubagentTeardownCallback }
export interface RecordSubagentStepParams extends WorkspaceScope {
  readonly subagentRunId: string; readonly event: SubagentCircuitEvent; readonly limits?: SubagentCircuitLimits;
  readonly startMs?: number; readonly onTrip?: SubagentTeardownCallback; readonly traceId?: TraceId;
}
export interface EvaluatePowerAndFleetRequest extends WorkspaceScope {
  readonly powerConfigPatch?: PowerGovernorConfigPatch; readonly powerTelemetry?: PowerTelemetryInput;
  readonly fleetCapacityInput?: unknown; readonly traceId?: TraceId;
}
export interface EvaluatePowerAndFleetResponse { readonly workspaceKey: string; readonly powerDecision: PowerBudgetDecision | null; readonly fleetPlan: FleetCapacityPlanResult | null }
export interface RouteEffortRequest extends WorkspaceScope { readonly input: unknown; readonly solvedAttempts?: unknown; readonly traceId?: TraceId }
export interface RouteEffortResponse { readonly workspaceKey: string; readonly route: EffortRouteResult; readonly efficiency: SolvedTaskEfficiencyResult | null }
export interface ValidateAgentLocatorPathParams extends RetrievalWorkspaceScope {
  readonly indexPath: string; readonly schemaVersion?: string; readonly destinationSlot?: "agent_context" | "fim_anchor0";
}
export interface ValidateAgentLocatorPathResult { readonly workspaceKey: string; readonly ownerKey: string; readonly resolvedIndexPath: string; readonly schemaVersion: string }
export interface CouncilHostFimSummary {
  readonly targetPath: string; readonly handleId: string; readonly handleReused: boolean;
  readonly anchor0ByteLength: number; readonly p95Ms: number; readonly withinLatencyBudget: boolean;
}
export interface CouncilHostWorkspaceSnapshot extends CouncilWorkspaceSnapshot {
  readonly retrieval: {
    readonly trackedSessionCount: number; readonly lastFimAssembly: CouncilHostFimSummary | null; readonly lastValidatedLocatorPath: string | null;
  };
}
export type CouncilHostWorkspaceListener = (snapshot: CouncilHostWorkspaceSnapshot) => void;
export interface CouncilHostRuntimeOptions {
  readonly hub?: CouncilRuntimeHub; readonly hubOptions?: CouncilRuntimeHubOptions;
  readonly retrievalBridge?: NativeRetrievalBridgeService;
  readonly retrievalOptions?: { readonly tier1Adapter?: Tier1FimAdapter; readonly tier2Adapter?: Tier2LocatorAdapter; readonly maxCachedHandles?: number };
  readonly logger?: ServiceLogger;
}

export interface ICouncilHostRuntime {
  readonly hub: CouncilRuntimeHub;
  readonly retrievalBridge: NativeRetrievalBridgeService;
  isDisposed(): boolean;
  setProjectDotenvAllowlist(params: WorkspaceScope & { readonly allowedKeys: readonly string[] }): Promise<readonly string[]>;
  sanitizeSessionImport(request: ImportExternalSessionRequest): Promise<ImportExternalSessionResponse>;
  buildSafeChildEnv(request: FilterChildSpawnEnvRequest): Promise<FilterChildSpawnEnvResponse>;
  registerSubagentTeardown(params: RegisterSubagentTeardownParams): () => void;
  recordSubagentStep(params: RecordSubagentStepParams): Promise<SubagentCircuitDecision>;
  evaluatePowerAndFleet(request: EvaluatePowerAndFleetRequest): Promise<EvaluatePowerAndFleetResponse>;
  routeEffort(request: RouteEffortRequest): Promise<RouteEffortResponse>;
  configureLocalModelRoute(scope: WorkspaceScope, params: ConfigureLocalModelRouteParams): Promise<LiveModelRouteSummary>;
  beginLocalModelTurn(scope: WorkspaceScope, alias?: string): Promise<LiveModelTurnBinding>;
  switchLocalModel(scope: WorkspaceScope, target: LocalModelTarget, expectedRevision: number, traceId?: TraceId): Promise<LiveModelRouteSummary>;
  evaluateTerminalFidelity(scope: WorkspaceScope, params: EvaluateTerminalFidelityParams): Promise<TerminalFidelityAssessment>;
  recordFimRecentEdit(scope: RetrievalWorkspaceScope, hunk: string): Promise<void>;
  assembleFimContext(request: AssembleTier1FimRequest): Promise<AssembleTier1FimResponse>;
  validateAgentLocatorPath(params: ValidateAgentLocatorPathParams): Promise<ValidateAgentLocatorPathResult>;
  locateAgentTargets(request: Tier2LocateRequest): Promise<Tier2LocateResponse>;
  getWorkspaceSnapshot(scope: CouncilHostWorkspaceScope): Promise<CouncilHostWorkspaceSnapshot>;
  subscribeWorkspace(scope: CouncilHostWorkspaceScope, listener: CouncilHostWorkspaceListener): () => void;
  dispose(): Promise<void>;
}

export const ICouncilHostRuntime = createServiceDescriptor<ICouncilHostRuntime>("council:host-runtime");

interface SubagentTeardownBucket {
  readonly workspaceKey: string;
  readonly callbacks: Set<SubagentTeardownCallback>;
  invoked: boolean;
  lastNotification?: SubagentTripNotification;
}

function normalizeScope(scope: WorkspaceScope): { readonly workspaceKey: string; readonly scope: WorkspaceScope } {
  const workspacePath = scope.workspacePath?.trim();
  if (!workspacePath) throw new Error("workspacePath is required.");
  const workspaceIdentity = scope.workspaceIdentity?.trim();
  const normalized: WorkspaceScope = workspaceIdentity ? { workspacePath, workspaceIdentity } : { workspacePath };
  return { workspaceKey: resolveWorkspaceKey(normalized), scope: normalized };
}

function retrievalOwnerKey(scope: RetrievalWorkspaceScope): { readonly workspaceKey: string; readonly ownerKey: string } {
  const { workspaceKey } = normalizeScope(scope);
  const session = scope.remoteSessionId?.trim() ?? "";
  return { workspaceKey, ownerKey: session ? `${workspaceKey}::session:${session}` : workspaceKey };
}

export class CouncilHostRuntime implements ICouncilHostRuntime {
  readonly hub: CouncilRuntimeHub;
  readonly retrievalBridge: NativeRetrievalBridgeService;

  private readonly logger: ServiceLogger;
  private readonly subagentRunOwners = new Map<string, string>();
  private readonly subagentTeardowns = new Map<string, SubagentTeardownBucket>();
  private readonly retrievalScopes = new Map<string, { readonly workspaceKey: string; readonly scope: RetrievalWorkspaceScope }>();
  private readonly lastFimByWorkspace = new Map<string, CouncilHostFimSummary>();
  private readonly lastLocatorPathByWorkspace = new Map<string, string>();
  private disposed = false;
  private disposePromise: Promise<void> | null = null;

  constructor(options: CouncilHostRuntimeOptions = {}) {
    this.logger = options.logger ?? createServiceLogger("CouncilHostRuntime");
    this.hub = options.hub ?? createCouncilRuntimeHub({ logger: this.logger, ...options.hubOptions });
    this.retrievalBridge =
      options.retrievalBridge ?? new NativeRetrievalBridgeService({ logger: this.logger, ...options.retrievalOptions });
  }

  isDisposed(): boolean { return this.disposed; }

  setProjectDotenvAllowlist(params: WorkspaceScope & { readonly allowedKeys: readonly string[] }) { this.assertActive(); return this.hub.setProjectDotenvAllowlist({ ...normalizeScope(params).scope, allowedKeys: params.allowedKeys }); }
  sanitizeSessionImport(request: ImportExternalSessionRequest) { this.assertActive(); return this.hub.importExternalSession({ ...request, ...normalizeScope(request).scope }); }
  buildSafeChildEnv(request: FilterChildSpawnEnvRequest) { this.assertActive(); return this.hub.filterChildSpawnEnvironment({ ...request, ...normalizeScope(request).scope }); }

  registerSubagentTeardown(params: RegisterSubagentTeardownParams): () => void {
    this.assertActive();
    const runId = params.subagentRunId.trim();
    if (!runId) throw new Error("subagentRunId must be non-empty.");
    const bucket = this.ensureSubagentBucket(runId, normalizeScope(params).workspaceKey);
    if (bucket.invoked && bucket.lastNotification) {
      void this.invokeTeardown(params.teardown, bucket.lastNotification);
      return () => undefined;
    }
    bucket.callbacks.add(params.teardown);
    return () => { bucket.callbacks.delete(params.teardown); };
  }

  async recordSubagentStep(params: RecordSubagentStepParams): Promise<SubagentCircuitDecision> {
    this.assertActive();
    const runId = params.subagentRunId.trim();
    if (!runId) throw new Error("subagentRunId must be non-empty.");
    const { workspaceKey, scope } = normalizeScope(params);
    const bucket = this.ensureSubagentBucket(runId, workspaceKey);
    if (params.onTrip && !bucket.invoked) bucket.callbacks.add(params.onTrip);

    const existing = await this.hub.subagentGuard.getSubagentBreakerStatus(runId);
    if (!existing) {
      await this.hub.startSubagentBreaker({
        ...scope, subagentRunId: runId, limits: params.limits ?? DEFAULT_SUBAGENT_LIMITS,
        startMs: params.startMs ?? params.event.nowMs, traceId: params.traceId,
        onTrip: (notification) => this.runSubagentTeardowns(notification),
      });
    } else if (existing.workspaceKey !== workspaceKey) {
      throw new Error(`Subagent run '${runId}' belongs to a different workspace.`);
    }

    const decision = await this.hub.observeSubagentEvent(scope, runId, params.event);
    if (decision.status === "tripped") {
      await this.runSubagentTeardowns({ subagentRunId: runId, workspaceKey, decision, traceId: params.traceId });
    }
    return decision;
  }

  async evaluatePowerAndFleet(request: EvaluatePowerAndFleetRequest): Promise<EvaluatePowerAndFleetResponse> {
    this.assertActive();
    const { workspaceKey, scope } = normalizeScope(request);
    if (request.powerConfigPatch) await this.hub.configurePowerGovernor(scope, request.powerConfigPatch, request.traceId);
    let powerDecision = request.powerTelemetry ? await this.hub.evaluatePowerTelemetry(scope, request.powerTelemetry, request.traceId) : null;
    let fleetPlan = request.fleetCapacityInput !== undefined ? await this.hub.planFleetCapacity(scope, request.fleetCapacityInput, request.traceId) : null;
    if (powerDecision === null || fleetPlan === null) {
      const current = await this.hub.powerFleetAndRouting.getWorkspaceSnapshot(scope);
      powerDecision ??= current.lastPowerDecision;
      fleetPlan ??= current.lastFleetPlan;
    }
    return Object.freeze({ workspaceKey, powerDecision, fleetPlan });
  }

  async routeEffort(request: RouteEffortRequest): Promise<RouteEffortResponse> {
    this.assertActive();
    const { workspaceKey, scope } = normalizeScope(request);
    const route = await this.hub.routeReasoningEffort(scope, request.input, request.traceId);
    const efficiency = request.solvedAttempts !== undefined
      ? await this.hub.recordSolvedTaskEfficiency(scope, request.solvedAttempts, request.traceId)
      : null;
    return Object.freeze({ workspaceKey, route, efficiency });
  }

  configureLocalModelRoute(scope: WorkspaceScope, params: ConfigureLocalModelRouteParams) { this.assertActive(); return this.hub.configureLocalModelRoute(normalizeScope(scope).scope, params); }
  beginLocalModelTurn(scope: WorkspaceScope, alias?: string) { this.assertActive(); return this.hub.beginLocalModelTurn(normalizeScope(scope).scope, alias); }
  switchLocalModel(scope: WorkspaceScope, target: LocalModelTarget, expectedRevision: number, traceId?: TraceId) { this.assertActive(); return this.hub.switchLocalModel(normalizeScope(scope).scope, target, expectedRevision, traceId); }
  evaluateTerminalFidelity(scope: WorkspaceScope, params: EvaluateTerminalFidelityParams) { this.assertActive(); return this.hub.evaluateTerminalFidelity(normalizeScope(scope).scope, params); }

  async recordFimRecentEdit(scope: RetrievalWorkspaceScope, hunk: string): Promise<void> {
    this.assertActive();
    this.trackRetrievalScope(scope);
    await this.retrievalBridge.recordRecentEdit(scope, hunk);
  }

  async assembleFimContext(request: AssembleTier1FimRequest): Promise<AssembleTier1FimResponse> {
    this.assertActive();
    this.trackRetrievalScope(request);
    const response = await this.retrievalBridge.assembleTier1FimContext(request);
    this.lastFimByWorkspace.set(response.workspaceKey, Object.freeze({
      targetPath: request.targetPath, handleId: response.handleId, handleReused: response.handleReused,
      anchor0ByteLength: response.anchor0ByteLength, p95Ms: response.p95Ms, withinLatencyBudget: response.withinLatencyBudget,
    }));
    return response;
  }

  async validateAgentLocatorPath(params: ValidateAgentLocatorPathParams): Promise<ValidateAgentLocatorPathResult> {
    this.assertActive();
    if (params.destinationSlot === "fim_anchor0") {
      throw new NativeRetrievalError("tier2_anchor0_slot_forbidden", "Tier-2 localization results cannot enter the Anchor-0 FIM slot.");
    }
    const { workspaceKey, ownerKey } = retrievalOwnerKey(params);
    const resolvedIndexPath = await this.retrievalBridge.verifyTier2IndexPath(params);
    this.lastLocatorPathByWorkspace.set(workspaceKey, resolvedIndexPath);
    return Object.freeze({ workspaceKey, ownerKey, resolvedIndexPath, schemaVersion: params.schemaVersion ?? TIER2_INDEX_SCHEMA_VERSION });
  }

  async locateAgentTargets(request: Tier2LocateRequest): Promise<Tier2LocateResponse> {
    this.assertActive();
    const result = await this.retrievalBridge.locateTier2AgentTargets(request);
    this.lastLocatorPathByWorkspace.set(result.workspaceKey, result.resolvedIndexPath);
    return result;
  }

  async getWorkspaceSnapshot(scope: CouncilHostWorkspaceScope): Promise<CouncilHostWorkspaceSnapshot> { return this.enrichSnapshot(await this.hub.getWorkspaceSnapshot(normalizeScope(scope).scope)); }
  subscribeWorkspace(scope: CouncilHostWorkspaceScope, listener: CouncilHostWorkspaceListener): () => void {
    this.assertActive();
    return this.hub.subscribe(normalizeScope(scope).scope, (snapshot) => listener(this.enrichSnapshot(snapshot)));
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    const trackedScopes = [...this.retrievalScopes.values()].map((entry) => entry.scope);
    this.retrievalScopes.clear();
    this.subagentTeardowns.clear();
    this.subagentRunOwners.clear();
    this.lastFimByWorkspace.clear();
    this.lastLocatorPathByWorkspace.clear();
    this.disposePromise = Promise.allSettled([
      ...trackedScopes.map((scope) => this.retrievalBridge.disposeWorkspace(scope)),
      this.hub.dispose(),
    ]).then(() => { this.logger.info(undefined, "Disposed CouncilHostRuntime."); });
    return this.disposePromise;
  }

  private assertActive(): void { if (this.disposed) throw new Error("CouncilHostRuntime has been disposed."); }

  private ensureSubagentBucket(runId: string, workspaceKey: string): SubagentTeardownBucket {
    const existingOwner = this.subagentRunOwners.get(runId);
    if (existingOwner && existingOwner !== workspaceKey) throw new Error(`Subagent run '${runId}' belongs to a different workspace.`);
    this.subagentRunOwners.set(runId, workspaceKey);
    let bucket = this.subagentTeardowns.get(runId);
    if (!bucket) {
      bucket = { workspaceKey, callbacks: new Set(), invoked: false };
      this.subagentTeardowns.set(runId, bucket);
    }
    return bucket;
  }

  private async runSubagentTeardowns(notification: SubagentTripNotification): Promise<void> {
    const bucket = this.subagentTeardowns.get(notification.subagentRunId);
    if (!bucket || bucket.invoked) return;
    bucket.invoked = true;
    bucket.lastNotification = notification;
    const callbacks = [...bucket.callbacks];
    bucket.callbacks.clear();
    for (const callback of callbacks) await this.invokeTeardown(callback, notification);
  }

  private async invokeTeardown(callback: SubagentTeardownCallback, notification: SubagentTripNotification): Promise<void> {
    try { await callback(notification); }
    catch (error) {
      this.logger.error(notification.traceId, `Teardown failed for '${notification.subagentRunId}' (${notification.workspaceKey}): ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private trackRetrievalScope(scope: RetrievalWorkspaceScope): void { const { workspaceKey, ownerKey } = retrievalOwnerKey(scope); this.retrievalScopes.set(ownerKey, { workspaceKey, scope }); }
  private enrichSnapshot(snapshot: CouncilWorkspaceSnapshot): CouncilHostWorkspaceSnapshot {
    let trackedSessionCount = 0;
    for (const entry of this.retrievalScopes.values()) if (entry.workspaceKey === snapshot.workspaceKey) trackedSessionCount += 1;
    return Object.freeze({
      ...snapshot,
      retrieval: Object.freeze({
        trackedSessionCount,
        lastFimAssembly: this.lastFimByWorkspace.get(snapshot.workspaceKey) ?? null,
        lastValidatedLocatorPath: this.lastLocatorPathByWorkspace.get(snapshot.workspaceKey) ?? null,
      }),
    });
  }
}

export function createCouncilHostRuntime(options: CouncilHostRuntimeOptions = {}): CouncilHostRuntime { return new CouncilHostRuntime(options); }
