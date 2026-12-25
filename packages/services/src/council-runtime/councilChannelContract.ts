// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Browser-safe ICouncilChannelService contract & descriptor exposed over
 * ServiceCollection.exposeOnChannelServer <-> ChannelClient / ProxyChannel
 * (specs/council-r7-seat2-live-desktop-wiring.md).
 *
 * Strictly zero Node builtins and zero runtime implementations.
 */
import type {
  CouncilAssembleFimContextParams,
  CouncilAssembleFimContextResult,
  CouncilFleetCapacityPlanResult,
  CouncilLiveModelRouteSummary,
  CouncilLocalModelTargetInput,
  CouncilPowerBudgetDecision,
  CouncilPowerGovernorConfigPatch,
  CouncilPowerTelemetryInput,
  CouncilEffortRouteResult,
  CouncilRetrievalScope,
  CouncilSolvedTaskEfficiencyResult,
  CouncilSanitizeSessionImportParams,
  CouncilSanitizeSessionImportResult,
  CouncilSnapshotChangedNotification,
  CouncilTerminalFidelityAssessment,
  CouncilValidateAgentLocatorPathParams,
  CouncilValidateAgentLocatorPathResult,
  CouncilWorkspaceScope,
  CouncilWorkspaceSnapshot,
  Event,
} from "@orvlet/rpc";
import type { SlashMenuResolution } from "@orvlet/shared/cli-and-ops/mcp-skill-slash-menu";
import { createServiceDescriptor } from "#src/descriptors.js";

export const COUNCIL_RUNTIME_CHANNEL_NAME = "council:runtime" as const;

export interface CouncilEvaluatePowerBudgetRequest extends CouncilWorkspaceScope {
  readonly telemetry: CouncilPowerTelemetryInput;
  readonly configPatch?: CouncilPowerGovernorConfigPatch;
  readonly traceId?: string;
}

export interface CouncilEvaluatePowerBudgetResult {
  readonly workspaceKey: string;
  readonly decision: CouncilPowerBudgetDecision;
}

export interface CouncilEvaluateFleetCapacityRequest extends CouncilWorkspaceScope {
  readonly input: unknown;
  readonly traceId?: string;
}

export interface CouncilEvaluateFleetCapacityResult {
  readonly workspaceKey: string;
  readonly plan: CouncilFleetCapacityPlanResult;
}

export interface CouncilRouteEffortRequest extends CouncilWorkspaceScope {
  readonly input: unknown;
  readonly solvedAttempts?: unknown;
  readonly traceId?: string;
}

export interface CouncilRouteEffortResult {
  readonly workspaceKey: string;
  readonly route: CouncilEffortRouteResult;
  readonly efficiency: CouncilSolvedTaskEfficiencyResult | null;
}

export interface CouncilEvaluateTerminalFidelityRequest extends CouncilWorkspaceScope {
  readonly modelId?: string;
  readonly classificationInput: unknown;
  readonly autonomousShellMode?: boolean;
  readonly traceId?: string;
}

export interface CouncilEvaluateTerminalFidelityResult {
  readonly workspaceKey: string;
  readonly assessment: CouncilTerminalFidelityAssessment;
}

export interface CouncilSwitchLocalModelRequest extends CouncilWorkspaceScope {
  readonly target: CouncilLocalModelTargetInput;
  readonly expectedRevision: number;
  readonly traceId?: string;
}

export interface CouncilSwitchLocalModelResult {
  readonly workspaceKey: string;
  readonly route: CouncilLiveModelRouteSummary;
}

/**
 * RPC channel contract for the single-owner Local Host / stdio Council runtime.
 * Host lifecycle disposal stays on the Host handle and is never exposed over RPC.
 */
export interface ICouncilChannelService {
  getWorkspaceSnapshot(params: CouncilRetrievalScope): Promise<CouncilWorkspaceSnapshot>;
  evaluatePowerBudget(params: CouncilEvaluatePowerBudgetRequest): Promise<CouncilEvaluatePowerBudgetResult>;
  evaluateFleetCapacity(params: CouncilEvaluateFleetCapacityRequest): Promise<CouncilEvaluateFleetCapacityResult>;
  routeEffort(params: CouncilRouteEffortRequest): Promise<CouncilRouteEffortResult>;
  evaluateTerminalFidelity(params: CouncilEvaluateTerminalFidelityRequest): Promise<CouncilEvaluateTerminalFidelityResult>;
  switchLocalModel(params: CouncilSwitchLocalModelRequest): Promise<CouncilSwitchLocalModelResult>;
  sanitizeSessionImport(params: CouncilSanitizeSessionImportParams): Promise<CouncilSanitizeSessionImportResult>;
  assembleFimContext(params: CouncilAssembleFimContextParams): Promise<CouncilAssembleFimContextResult>;
  validateAgentLocatorPath(params: CouncilValidateAgentLocatorPathParams): Promise<CouncilValidateAgentLocatorPathResult>;
  /** Row 3400: returns workspace-scoped resolved slash-menu skills (including external MCP `/server:skill` entries). */
  getSlashMenu?(params: CouncilWorkspaceScope): Promise<SlashMenuResolution>;
  readonly onSnapshotChanged: Event<CouncilSnapshotChangedNotification>;
  onDynamicSnapshotChanged(scope: CouncilWorkspaceScope): Event<CouncilSnapshotChangedNotification>;
}

export const ICouncilChannelService = createServiceDescriptor<ICouncilChannelService>(
  COUNCIL_RUNTIME_CHANNEL_NAME,
);
