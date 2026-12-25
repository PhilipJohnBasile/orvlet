// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Single-owner Local Host CouncilRuntimeHub facade composing SessionImportGuardService,
 * SubagentGuardService, McpSkillAndProfileService, and PowerFleetAndRoutingService
 * (specs/council-r3-wave-c-desktop-shell-and-runtime-hub.md).
 */
import { resolveWorkspaceKey, type TraceId } from "@orvlet/shared";
import type { EngineProfileResolutionRequest, EngineProfileResolutionResult } from "@orvlet/shared/cli-and-ops/engine-profile-router";
import type { PreSkillShellCommandInput, PreSkillShellCommandResult, PreSkillShellHookRegistration, SlashMenuResolution } from "@orvlet/shared/cli-and-ops/mcp-skill-and-hooks";
import type { BlockedDialogDescriptorInput } from "@orvlet/shared/cli-and-ops/terminal-osc7577-and-notices";
import type { SubagentCircuitDecision, SubagentCircuitEvent } from "@orvlet/shared/subagent-circuit-breaker";
import type { LocalModelTarget } from "@orvlet/shared/wave-a/websearch-bridge-and-live-switch";
import type { PowerBudgetDecision, PowerGovernorConfig, PowerTelemetryInput } from "@orvlet/shared/workbench/power-budget-governor";
import { createServiceDescriptor } from "#src/descriptors.js";
import { createServiceLogger, type ServiceLogger } from "#src/logger/serviceLogger.js";
import {
  createMcpSkillAndProfileService, type IMcpSkillAndProfileService,
  type RegisterSlashMenuSkillsParams, type WorkspaceBlockedDialogEvent,
} from "./mcpSkillAndProfileService.js";
import {
  createPowerFleetAndRoutingService, type ConfigureLocalModelRouteParams, type EffortRouteResult,
  type EvaluateTerminalFidelityParams, type FleetCapacityPlanResult, type IPowerFleetAndRoutingService,
  type LiveModelRouteSummary, type LiveModelTurnBinding, type PowerFleetRoutingWorkspaceSnapshot,
  type PowerGovernorConfigPatch, type SolvedTaskEfficiencyResult, type TerminalFidelityAssessment,
} from "./powerFleetAndRoutingService.js";
import {
  createSessionImportGuardService, type FilterChildSpawnEnvRequest, type FilterChildSpawnEnvResponse,
  type ImportExternalSessionRequest, type ImportExternalSessionResponse, type ISessionImportGuardService,
  type SessionImportRedactionTotals, type WorkspaceScope,
} from "./sessionImportGuardService.js";
import {
  createSubagentGuardService, type EpisodeDispatchResult, type ISubagentGuardService,
  type StartEpisodeGuardParams, type StartSubagentBreakerParams, type SubagentBreakerSnapshot,
} from "./subagentGuardService.js";
import type { z } from "zod";
import type { VerifierRawMessage, VerifierRawToolObservation, VisibleVerifierProjection } from "@orvlet/shared/agent-harness-guards";

const MAX_REENTRANT_BROADCAST_PASSES = 2;

export interface CouncilWorkspaceSnapshot {
  readonly workspaceKey: string;
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
  readonly revision: number;
  readonly updatedAt: string;
  readonly disposed: boolean;
  readonly sessionImport: {
    readonly dotenvAllowlist: readonly string[];
    readonly redactionTotals: SessionImportRedactionTotals;
    readonly recentAuditCount: number;
  };
  readonly subagent: {
    readonly activeBreakerIds: readonly string[];
    readonly trippedBreakerIds: readonly string[];
    readonly activeEpisodeIds: readonly string[];
  };
  readonly mcpAndProfile: {
    readonly slashMenuEntryCount: number;
    readonly slashMenuCollisionCount: number;
    readonly blockedDialogCount: number;
    readonly persistenceNoticeCount: number;
  };
  readonly powerAndFleet: PowerFleetRoutingWorkspaceSnapshot;
}

export type CouncilWorkspaceListener = (snapshot: CouncilWorkspaceSnapshot) => void;

export interface ICouncilRuntimeHub {
  readonly sessionImportGuard: ISessionImportGuardService;
  readonly subagentGuard: ISubagentGuardService;
  readonly mcpSkillAndProfile: IMcpSkillAndProfileService;
  readonly powerFleetAndRouting: IPowerFleetAndRoutingService;
  isDisposed(): boolean;
  getWorkspaceSnapshot(scope: WorkspaceScope): Promise<CouncilWorkspaceSnapshot>;
  subscribe(scope: WorkspaceScope, listener: CouncilWorkspaceListener): () => void;
  dispose(): Promise<void>;
  setProjectDotenvAllowlist(params: WorkspaceScope & { readonly allowedKeys: readonly string[] }): Promise<readonly string[]>;
  importExternalSession(request: ImportExternalSessionRequest): Promise<ImportExternalSessionResponse>;
  filterChildSpawnEnvironment(request: FilterChildSpawnEnvRequest): Promise<FilterChildSpawnEnvResponse>;
  startSubagentBreaker(params: StartSubagentBreakerParams): Promise<SubagentBreakerSnapshot>;
  observeSubagentEvent(scope: WorkspaceScope, subagentRunId: string, event: SubagentCircuitEvent): Promise<SubagentCircuitDecision>;
  disposeSubagentBreaker(scope: WorkspaceScope, subagentRunId: string): Promise<boolean>;
  startEpisode(params: StartEpisodeGuardParams): Promise<{ episodeId: string; toolsSha256: string; workspaceKey: string }>;
  resolveEpisodeToolsForTurn(episodeId: string, proposedToolsJson: string, modelTurn?: number): Promise<string>;
  dispatchEpisodeTool<T>(episodeId: string, tool: string, rawArguments: string, schema: z.ZodType<T>, modelTurn?: number): Promise<EpisodeDispatchResult<T>>;
  completeEpisodeTool(episodeId: string, ticket: symbol, outcome: "success" | "failed" | "edited"): Promise<boolean>;
  projectVisibleVerifierInput(input: { readonly messages?: readonly VerifierRawMessage[]; readonly toolObservations?: readonly VerifierRawToolObservation[] }): VisibleVerifierProjection;
  disposeEpisode(scope: WorkspaceScope, episodeId: string): Promise<boolean>;
  registerSlashMenuSkills(params: RegisterSlashMenuSkillsParams): Promise<SlashMenuResolution>;
  evaluatePreSkillShellCommand(input: PreSkillShellCommandInput, extraHooks?: readonly PreSkillShellHookRegistration[], defaultTimeoutMs?: number, traceId?: TraceId): Promise<PreSkillShellCommandResult>;
  emitBlockedDialog(scope: WorkspaceScope, descriptor: BlockedDialogDescriptorInput, traceId?: TraceId): Promise<WorkspaceBlockedDialogEvent>;
  resolveProfile(request: EngineProfileResolutionRequest, traceId?: TraceId): Promise<EngineProfileResolutionResult>;
  configurePowerGovernor(scope: WorkspaceScope, patch: PowerGovernorConfigPatch, traceId?: TraceId): Promise<PowerGovernorConfig>;
  evaluatePowerTelemetry(scope: WorkspaceScope, input: PowerTelemetryInput, traceId?: TraceId): Promise<PowerBudgetDecision>;
  planFleetCapacity(scope: WorkspaceScope, input: unknown, traceId?: TraceId): Promise<FleetCapacityPlanResult>;
  routeReasoningEffort(scope: WorkspaceScope, input: unknown, traceId?: TraceId): Promise<EffortRouteResult>;
  recordSolvedTaskEfficiency(scope: WorkspaceScope, attempts: unknown, traceId?: TraceId): Promise<SolvedTaskEfficiencyResult>;
  configureLocalModelRoute(scope: WorkspaceScope, params: ConfigureLocalModelRouteParams): Promise<LiveModelRouteSummary>;
  beginLocalModelTurn(scope: WorkspaceScope, alias?: string): Promise<LiveModelTurnBinding>;
  switchLocalModel(scope: WorkspaceScope, target: LocalModelTarget, expectedRevision: number, traceId?: TraceId): Promise<LiveModelRouteSummary>;
  evaluateTerminalFidelity(scope: WorkspaceScope, params: EvaluateTerminalFidelityParams): Promise<TerminalFidelityAssessment>;
}

export const ICouncilRuntimeHub = createServiceDescriptor<ICouncilRuntimeHub>("council:runtime-hub");

export interface CouncilRuntimeHubOptions {
  readonly sessionImportGuard?: ISessionImportGuardService;
  readonly subagentGuard?: ISubagentGuardService;
  readonly mcpSkillAndProfile?: IMcpSkillAndProfileService;
  readonly powerFleetAndRouting?: IPowerFleetAndRoutingService;
  readonly now?: () => Date;
  readonly logger?: ServiceLogger;
}

interface SubscriptionEntry {
  readonly listener: CouncilWorkspaceListener;
  active: boolean;
  lastDeliveredRevision: number;
}

interface WorkspaceRunRegistry {
  readonly breakerIds: Set<string>;
  readonly episodeIds: Set<string>;
}

export class CouncilRuntimeHub implements ICouncilRuntimeHub {
  readonly sessionImportGuard: ISessionImportGuardService;
  readonly subagentGuard: ISubagentGuardService;
  readonly mcpSkillAndProfile: IMcpSkillAndProfileService;
  readonly powerFleetAndRouting: IPowerFleetAndRoutingService;

  private readonly now: () => Date;
  private readonly logger: ServiceLogger;
  private readonly revisions = new Map<string, number>();
  private readonly listeners = new Map<string, Set<SubscriptionEntry>>();
  private readonly workspaceRuns = new Map<string, WorkspaceRunRegistry>();
  private readonly broadcasting = new Set<string>();
  private readonly activeListenerWorkspaces = new Set<string>();
  private readonly reentrantHops = new Map<string, number>();
  private readonly pendingPublish = new Map<string, WorkspaceScope>();
  private disposed = false;

  constructor(options: CouncilRuntimeHubOptions = {}) {
    this.logger = options.logger ?? createServiceLogger("CouncilRuntimeHub");
    this.now = options.now ?? (() => new Date());
    this.sessionImportGuard = options.sessionImportGuard ?? createSessionImportGuardService({ now: this.now });
    this.subagentGuard = options.subagentGuard ?? createSubagentGuardService();
    this.mcpSkillAndProfile = options.mcpSkillAndProfile ?? createMcpSkillAndProfileService();
    this.powerFleetAndRouting = options.powerFleetAndRouting ?? createPowerFleetAndRoutingService();
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  async getWorkspaceSnapshot(scope: WorkspaceScope): Promise<CouncilWorkspaceSnapshot> {
    const workspaceKey = resolveWorkspaceKey(scope);
    const [dotenvAllowlist, redactionTotals, auditEvents, slashMenu, powerAndFleet] = await Promise.all([
      this.sessionImportGuard.getProjectDotenvAllowlist(scope),
      this.sessionImportGuard.getRedactionTotals(scope),
      this.sessionImportGuard.listAuditEvents(scope),
      this.mcpSkillAndProfile.getSlashMenu(scope),
      this.powerFleetAndRouting.getWorkspaceSnapshot(scope),
    ]);

    const runs = this.workspaceRuns.get(workspaceKey);
    const activeBreakerIds: string[] = [];
    const trippedBreakerIds: string[] = [];
    if (runs) {
      for (const runId of [...runs.breakerIds].sort()) {
        const status = await this.subagentGuard.getSubagentBreakerStatus(runId);
        if (!status) continue;
        activeBreakerIds.push(runId);
        if (status.tripped) trippedBreakerIds.push(runId);
      }
    }

    return Object.freeze({
      workspaceKey,
      workspacePath: scope.workspacePath,
      ...(scope.workspaceIdentity?.trim() ? { workspaceIdentity: scope.workspaceIdentity.trim() } : {}),
      revision: this.revisions.get(workspaceKey) ?? 0,
      updatedAt: this.now().toISOString(),
      disposed: this.disposed,
      sessionImport: Object.freeze({ dotenvAllowlist, redactionTotals, recentAuditCount: auditEvents.length }),
      subagent: Object.freeze({ activeBreakerIds, trippedBreakerIds, activeEpisodeIds: runs ? [...runs.episodeIds].sort() : [] }),
      mcpAndProfile: Object.freeze({
        slashMenuEntryCount: slashMenu.entries.length,
        slashMenuCollisionCount: slashMenu.collisions.length,
        blockedDialogCount: this.mcpSkillAndProfile.listBlockedDialogs(scope).length,
        persistenceNoticeCount: this.mcpSkillAndProfile.listPersistenceNotices().length,
      }),
      powerAndFleet,
    });
  }

  subscribe(scope: WorkspaceScope, listener: CouncilWorkspaceListener): () => void {
    this.assertActive();
    const workspaceKey = resolveWorkspaceKey(scope);
    const entry: SubscriptionEntry = { listener, active: true, lastDeliveredRevision: -1 };
    let bucket = this.listeners.get(workspaceKey);
    if (!bucket) {
      bucket = new Set();
      this.listeners.set(workspaceKey, bucket);
    }
    bucket.add(entry);
    return () => {
      if (!entry.active) return;
      entry.active = false;
      const current = this.listeners.get(workspaceKey);
      current?.delete(entry);
      if (current && current.size === 0) this.listeners.delete(workspaceKey);
    };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const bucket of this.listeners.values()) {
      for (const entry of bucket) entry.active = false;
    }
    this.listeners.clear();
    this.pendingPublish.clear();
    this.broadcasting.clear();
    this.activeListenerWorkspaces.clear();
    this.reentrantHops.clear();
    const disposals: Promise<unknown>[] = [];
    for (const runs of this.workspaceRuns.values()) {
      for (const runId of runs.breakerIds) disposals.push(this.subagentGuard.disposeSubagentBreaker(runId));
      for (const episodeId of runs.episodeIds) disposals.push(this.subagentGuard.disposeEpisode(episodeId));
    }
    this.workspaceRuns.clear();
    await Promise.allSettled(disposals);
    this.powerFleetAndRouting.dispose();
    this.logger.info(undefined, "Disposed CouncilRuntimeHub and released workspace listeners.");
  }

  setProjectDotenvAllowlist(params: WorkspaceScope & { readonly allowedKeys: readonly string[] }) { return this.mutateWorkspace(params, () => this.sessionImportGuard.setProjectDotenvAllowlist(params)); }
  importExternalSession(request: ImportExternalSessionRequest) { return this.mutateWorkspace(request, () => this.sessionImportGuard.importExternalSession(request)); }
  filterChildSpawnEnvironment(request: FilterChildSpawnEnvRequest) { return this.mutateWorkspace(request, () => this.sessionImportGuard.filterChildSpawnEnvironment(request)); }
  startSubagentBreaker(params: StartSubagentBreakerParams) {
    return this.mutateWorkspace(params, async () => {
      const result = await this.subagentGuard.startSubagentBreaker(params);
      this.getOrCreateRuns(resolveWorkspaceKey(params)).breakerIds.add(result.subagentRunId);
      return result;
    });
  }
  observeSubagentEvent(scope: WorkspaceScope, subagentRunId: string, event: SubagentCircuitEvent) { return this.mutateWorkspace(scope, () => this.subagentGuard.observeSubagentEvent(subagentRunId, event)); }
  async disposeSubagentBreaker(scope: WorkspaceScope, subagentRunId: string): Promise<boolean> {
    this.assertActive();
    const removed = await this.subagentGuard.disposeSubagentBreaker(subagentRunId);
    this.workspaceRuns.get(resolveWorkspaceKey(scope))?.breakerIds.delete(subagentRunId);
    if (removed) await this.publishWorkspace(scope);
    return removed;
  }
  startEpisode(params: StartEpisodeGuardParams) {
    return this.mutateWorkspace(params, async () => {
      const result = await this.subagentGuard.startEpisode(params);
      this.getOrCreateRuns(result.workspaceKey).episodeIds.add(result.episodeId);
      return result;
    });
  }
  resolveEpisodeToolsForTurn(episodeId: string, proposedToolsJson: string, modelTurn?: number) {
    this.assertActive();
    return this.subagentGuard.resolveToolsForTurn(episodeId, proposedToolsJson, modelTurn);
  }
  dispatchEpisodeTool<T>(episodeId: string, tool: string, rawArguments: string, schema: z.ZodType<T>, modelTurn?: number) {
    this.assertActive();
    return this.subagentGuard.dispatchEpisodeTool(episodeId, tool, rawArguments, schema, modelTurn);
  }
  completeEpisodeTool(episodeId: string, ticket: symbol, outcome: "success" | "failed" | "edited") {
    this.assertActive();
    return this.subagentGuard.completeEpisodeTool(episodeId, ticket, outcome);
  }
  projectVisibleVerifierInput(input: { readonly messages?: readonly VerifierRawMessage[]; readonly toolObservations?: readonly VerifierRawToolObservation[] }) {
    this.assertActive();
    return this.subagentGuard.projectVisibleVerifierInput(input);
  }
  async disposeEpisode(scope: WorkspaceScope, episodeId: string): Promise<boolean> {
    this.assertActive();
    const removed = await this.subagentGuard.disposeEpisode(episodeId);
    this.workspaceRuns.get(resolveWorkspaceKey(scope))?.episodeIds.delete(episodeId);
    if (removed) await this.publishWorkspace(scope);
    return removed;
  }
  registerSlashMenuSkills(params: RegisterSlashMenuSkillsParams) { return this.mutateWorkspace(params, () => this.mcpSkillAndProfile.registerSlashMenuSkills(params)); }
  evaluatePreSkillShellCommand(input: PreSkillShellCommandInput, extraHooks?: readonly PreSkillShellHookRegistration[], defaultTimeoutMs?: number, traceId?: TraceId) {
    this.assertActive();
    return this.mcpSkillAndProfile.evaluatePreSkillShellCommand(input, extraHooks, defaultTimeoutMs, traceId);
  }
  emitBlockedDialog(scope: WorkspaceScope, descriptor: BlockedDialogDescriptorInput, traceId?: TraceId) { return this.mutateWorkspace(scope, () => this.mcpSkillAndProfile.emitBlockedDialog(scope, descriptor, traceId)); }
  resolveProfile(request: EngineProfileResolutionRequest, traceId?: TraceId) { this.assertActive(); return this.mcpSkillAndProfile.resolveProfile(request, traceId); }
  configurePowerGovernor(scope: WorkspaceScope, patch: PowerGovernorConfigPatch, traceId?: TraceId) { return this.mutateWorkspace(scope, () => this.powerFleetAndRouting.configurePowerGovernor(scope, patch, traceId)); }
  evaluatePowerTelemetry(scope: WorkspaceScope, input: PowerTelemetryInput, traceId?: TraceId) { return this.mutateWorkspace(scope, () => this.powerFleetAndRouting.evaluatePowerTelemetry(scope, input, traceId)); }
  planFleetCapacity(scope: WorkspaceScope, input: unknown, traceId?: TraceId) { return this.mutateWorkspace(scope, () => this.powerFleetAndRouting.planFleetCapacity(scope, input, traceId)); }
  routeReasoningEffort(scope: WorkspaceScope, input: unknown, traceId?: TraceId) { return this.mutateWorkspace(scope, () => this.powerFleetAndRouting.routeReasoningEffort(scope, input, traceId)); }
  recordSolvedTaskEfficiency(scope: WorkspaceScope, attempts: unknown, traceId?: TraceId) { return this.mutateWorkspace(scope, () => this.powerFleetAndRouting.recordSolvedTaskEfficiency(scope, attempts, traceId)); }
  configureLocalModelRoute(scope: WorkspaceScope, params: ConfigureLocalModelRouteParams) { return this.mutateWorkspace(scope, () => this.powerFleetAndRouting.configureLocalModelRoute(scope, params)); }
  beginLocalModelTurn(scope: WorkspaceScope, alias?: string) { this.assertActive(); return this.powerFleetAndRouting.beginLocalModelTurn(scope, alias); }
  switchLocalModel(scope: WorkspaceScope, target: LocalModelTarget, expectedRevision: number, traceId?: TraceId) { return this.mutateWorkspace(scope, () => this.powerFleetAndRouting.switchLocalModel(scope, target, expectedRevision, traceId)); }
  evaluateTerminalFidelity(scope: WorkspaceScope, params: EvaluateTerminalFidelityParams) { return this.mutateWorkspace(scope, () => this.powerFleetAndRouting.evaluateTerminalFidelity(scope, params)); }

  private assertActive(): void {
    if (this.disposed) throw new Error("CouncilRuntimeHub has been disposed.");
  }

  private async mutateWorkspace<T>(scope: WorkspaceScope, work: () => Promise<T>): Promise<T> {
    this.assertActive();
    const workspaceKey = resolveWorkspaceKey(scope);
    const isReentrant = this.activeListenerWorkspaces.has(workspaceKey);
    const hops = isReentrant ? (this.reentrantHops.get(workspaceKey) ?? 0) + 1 : 0;
    this.reentrantHops.set(workspaceKey, hops);
    const result = await work();
    if (hops > MAX_REENTRANT_BROADCAST_PASSES) {
      this.revisions.set(workspaceKey, (this.revisions.get(workspaceKey) ?? 0) + 1);
      this.logger.warn(undefined, `Suppressed cyclic re-entrant broadcast for workspace '${workspaceKey}'.`);
      return result;
    }
    await this.publishWorkspace(scope);
    return result;
  }

  private getOrCreateRuns(workspaceKey: string): WorkspaceRunRegistry {
    let runs = this.workspaceRuns.get(workspaceKey);
    if (!runs) {
      runs = { breakerIds: new Set(), episodeIds: new Set() };
      this.workspaceRuns.set(workspaceKey, runs);
    }
    return runs;
  }

  private async publishWorkspace(scope: WorkspaceScope): Promise<void> {
    const workspaceKey = resolveWorkspaceKey(scope);
    this.revisions.set(workspaceKey, (this.revisions.get(workspaceKey) ?? 0) + 1);
    if (this.disposed) return;
    if (this.broadcasting.has(workspaceKey)) {
      this.pendingPublish.set(workspaceKey, scope);
      return;
    }
    this.broadcasting.add(workspaceKey);
    try {
      let currentScope: WorkspaceScope | undefined = scope;
      let passes = 0;
      while (currentScope && !this.disposed) {
        const bucket = this.listeners.get(workspaceKey);
        if (!bucket || bucket.size === 0) break;
        const snapshot = await this.getWorkspaceSnapshot(currentScope);
        if (this.disposed) break;
        for (const entry of [...bucket]) {
          if (!entry.active || this.disposed || snapshot.revision <= entry.lastDeliveredRevision) continue;
          entry.lastDeliveredRevision = snapshot.revision;
          this.activeListenerWorkspaces.add(workspaceKey);
          try {
            entry.listener(snapshot);
          } catch (error) {
            this.logger.warn(undefined, `Workspace listener error for '${workspaceKey}': ${error instanceof Error ? error.message : String(error)}`);
          } finally {
            this.activeListenerWorkspaces.delete(workspaceKey);
          }
        }
        const nextPending = this.pendingPublish.get(workspaceKey);
        this.pendingPublish.delete(workspaceKey);
        if (!nextPending) break;
        passes += 1;
        if (passes > MAX_REENTRANT_BROADCAST_PASSES) {
          this.logger.warn(undefined, `Suppressed cyclic re-entrant broadcast for workspace '${workspaceKey}'.`);
          break;
        }
        currentScope = nextPending;
      }
    } finally {
      this.pendingPublish.delete(workspaceKey);
      this.broadcasting.delete(workspaceKey);
    }
  }
}

export function createCouncilRuntimeHub(options: CouncilRuntimeHubOptions = {}): CouncilRuntimeHub {
  return new CouncilRuntimeHub(options);
}
