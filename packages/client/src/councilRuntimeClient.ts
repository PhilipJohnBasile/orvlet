// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/** Browser-safe CouncilRuntimeClient over injectable JSON-RPC transport (specs/council-r6-seat4-council-rpc-and-renderer-mount.md). */
import {
  COUNCIL_RPC_ERROR_CODES, COUNCIL_RPC_METHODS, COUNCIL_RPC_NOTIFICATIONS, CouncilRpcError,
  councilAssembleFimContextResultSchema, councilEvaluateFleetCapacityResultSchema,
  councilEvaluatePowerBudgetResultSchema, councilEvaluateTerminalFidelityResultSchema,
  councilGetWorkspaceSnapshotResultSchema, councilRetrievalScopeSchema, councilRpcErrorObjectSchema,
  councilRouteEffortResultSchema, councilSanitizeSessionImportResultSchema, councilSnapshotChangedNotificationSchema,
  councilSwitchLocalModelResultSchema, councilValidateAgentLocatorPathResultSchema,
  councilWorkspaceScopeSchema, formatCouncilZodIssues, isCouncilRpcError, resolveCouncilWorkspaceKey,
  type CouncilAssembleFimContextParams, type CouncilAssembleFimContextResult,
  type CouncilFleetCapacityPlanResult, type CouncilLiveModelRouteSummary,
  type CouncilLocalModelTargetInput, type CouncilPowerBudgetDecision,
  type CouncilPowerGovernorConfigPatch, type CouncilPowerTelemetryInput,
  type CouncilRetrievalScope, type CouncilRouteEffortResult, type CouncilSanitizeSessionImportParams,
  type CouncilSanitizeSessionImportResult, type CouncilTerminalFidelityAssessment,
  type CouncilValidateAgentLocatorPathParams, type CouncilValidateAgentLocatorPathResult,
  type CouncilWorkspaceScope, type CouncilWorkspaceSnapshot,
} from "@orvlet/rpc";

export type CouncilRpcNotificationHandler = (method: string, params: unknown) => void;

export interface CouncilRpcTransport {
  request(method: string, params: unknown): Promise<unknown>;
  onNotification(handler: CouncilRpcNotificationHandler): () => void;
}

export interface CouncilRuntimeClientOptions {
  readonly transport: CouncilRpcTransport;
  readonly onListenerError?: (workspaceKey: string, error: unknown) => void;
}

export interface EvaluateCouncilTerminalFidelityParams {
  readonly modelId?: string;
  readonly classificationInput: unknown;
  readonly autonomousShellMode?: boolean;
  readonly traceId?: string;
}

export interface EvaluateCouncilPowerOptions {
  readonly configPatch?: CouncilPowerGovernorConfigPatch;
  readonly traceId?: string;
}

export interface RouteCouncilEffortOptions {
  readonly solvedAttempts?: unknown;
  readonly traceId?: string;
}

export type CouncilWorkspaceSnapshotListener = (snapshot: CouncilWorkspaceSnapshot) => void;

interface SubscriberEntry {
  readonly listener: CouncilWorkspaceSnapshotListener;
  active: boolean;
  lastDeliveredRevision: number;
}

interface SafeParseSchema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: Parameters<typeof formatCouncilZodIssues>[0] };
}

function normalizeScope(scope: CouncilWorkspaceScope): { readonly workspaceKey: string; readonly scope: CouncilWorkspaceScope } {
  const candidate = {
    workspacePath: scope.workspacePath,
    ...(scope.workspaceIdentity !== undefined ? { workspaceIdentity: scope.workspaceIdentity } : {}),
  };
  const parsed = councilWorkspaceScopeSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new CouncilRpcError(COUNCIL_RPC_ERROR_CODES.INVALID_PARAMS, "Invalid workspace scope.", {
      kind: "invalid_params", issues: formatCouncilZodIssues(parsed.error),
    });
  }
  const identity = parsed.data.workspaceIdentity?.trim();
  const cleanScope: CouncilWorkspaceScope = identity
    ? { workspacePath: parsed.data.workspacePath, workspaceIdentity: identity }
    : { workspacePath: parsed.data.workspacePath };
  return { workspaceKey: resolveCouncilWorkspaceKey(cleanScope), scope: cleanScope };
}

function normalizeRetrievalScope(scope: CouncilRetrievalScope): { readonly workspaceKey: string; readonly scope: CouncilRetrievalScope } {
  const candidate = {
    workspacePath: scope.workspacePath,
    ...(scope.workspaceIdentity !== undefined ? { workspaceIdentity: scope.workspaceIdentity } : {}),
    ...(scope.remoteSessionId !== undefined ? { remoteSessionId: scope.remoteSessionId } : {}),
  };
  const parsed = councilRetrievalScopeSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new CouncilRpcError(COUNCIL_RPC_ERROR_CODES.INVALID_PARAMS, "Invalid retrieval workspace scope.", {
      kind: "invalid_params", issues: formatCouncilZodIssues(parsed.error),
    });
  }
  const identity = parsed.data.workspaceIdentity?.trim();
  const remoteSessionId = parsed.data.remoteSessionId?.trim();
  const cleanScope: CouncilRetrievalScope = {
    workspacePath: parsed.data.workspacePath,
    ...(identity ? { workspaceIdentity: identity } : {}),
    ...(remoteSessionId ? { remoteSessionId } : {}),
  };
  return { workspaceKey: resolveCouncilWorkspaceKey(cleanScope), scope: cleanScope };
}

function toRpcError(error: unknown): CouncilRpcError {
  if (isCouncilRpcError(error)) return error;
  const wireError = councilRpcErrorObjectSchema.safeParse(error);
  if (wireError.success) return new CouncilRpcError(wireError.data.code, wireError.data.message, wireError.data.data);
  return new CouncilRpcError(
    COUNCIL_RPC_ERROR_CODES.INTERNAL_ERROR,
    error instanceof Error ? error.message : "Council RPC transport request failed.",
    { kind: "transport_error" },
  );
}

export class CouncilRuntimeClient {
  private readonly transport: CouncilRpcTransport;
  private readonly onListenerError: CouncilRuntimeClientOptions["onListenerError"];
  private readonly listenersByWorkspace = new Map<string, Set<SubscriberEntry>>();
  private readonly emittingWorkspaces = new Set<string>();
  private unsubscribeTransport: (() => void) | null = null;
  private totalSubscriberCount = 0;
  private disposed = false;

  constructor(options: CouncilRuntimeClientOptions) {
    this.transport = options.transport;
    this.onListenerError = options.onListenerError;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  subscribe(scope: CouncilWorkspaceScope, listener: CouncilWorkspaceSnapshotListener): () => void {
    this.assertActive();
    const { workspaceKey } = normalizeScope(scope);
    const entry: SubscriberEntry = { listener, active: true, lastDeliveredRevision: -1 };
    let bucket = this.listenersByWorkspace.get(workspaceKey);
    if (!bucket) {
      bucket = new Set();
      this.listenersByWorkspace.set(workspaceKey, bucket);
    }
    bucket.add(entry);
    this.totalSubscriberCount += 1;
    this.ensureTransportNotificationSubscription();

    return () => {
      if (!entry.active) return;
      entry.active = false;
      const current = this.listenersByWorkspace.get(workspaceKey);
      current?.delete(entry);
      if (current && current.size === 0) this.listenersByWorkspace.delete(workspaceKey);
      this.totalSubscriberCount = Math.max(0, this.totalSubscriberCount - 1);
      if (this.totalSubscriberCount === 0) this.detachTransportNotificationSubscription();
    };
  }

  async getWorkspaceSnapshot(scope: CouncilWorkspaceScope): Promise<CouncilWorkspaceSnapshot> {
    const { workspaceKey, scope: cleanScope } = normalizeScope(scope);
    return this.requestScoped(COUNCIL_RPC_METHODS.getWorkspaceSnapshot, cleanScope, councilGetWorkspaceSnapshotResultSchema, workspaceKey);
  }

  async evaluatePowerTelemetry(
    scope: CouncilWorkspaceScope,
    input: CouncilPowerTelemetryInput,
    options?: EvaluateCouncilPowerOptions,
  ): Promise<CouncilPowerBudgetDecision> {
    const { workspaceKey, scope: cleanScope } = normalizeScope(scope);
    const res = await this.requestScoped(
      COUNCIL_RPC_METHODS.evaluatePowerBudget,
      {
        ...cleanScope, telemetry: input,
        ...(options?.configPatch !== undefined ? { configPatch: options.configPatch } : {}),
        ...(options?.traceId !== undefined ? { traceId: options.traceId } : {}),
      },
      councilEvaluatePowerBudgetResultSchema,
      workspaceKey,
    );
    return res.decision;
  }

  async planFleetCapacity(scope: CouncilWorkspaceScope, input: unknown, traceId?: string): Promise<CouncilFleetCapacityPlanResult> {
    const { workspaceKey, scope: cleanScope } = normalizeScope(scope);
    const res = await this.requestScoped(
      COUNCIL_RPC_METHODS.evaluateFleetCapacity,
      { ...cleanScope, input, ...(traceId !== undefined ? { traceId } : {}) },
      councilEvaluateFleetCapacityResultSchema,
      workspaceKey,
    );
    return res.plan;
  }

  async routeEffort(
    scope: CouncilWorkspaceScope,
    input: unknown,
    options?: RouteCouncilEffortOptions,
  ): Promise<CouncilRouteEffortResult> {
    const { workspaceKey, scope: cleanScope } = normalizeScope(scope);
    return this.requestScoped(
      COUNCIL_RPC_METHODS.routeEffort,
      {
        ...cleanScope, input,
        ...(options?.solvedAttempts !== undefined ? { solvedAttempts: options.solvedAttempts } : {}),
        ...(options?.traceId !== undefined ? { traceId: options.traceId } : {}),
      },
      councilRouteEffortResultSchema,
      workspaceKey,
    );
  }

  async evaluateTerminalFidelity(
    scope: CouncilWorkspaceScope,
    params: EvaluateCouncilTerminalFidelityParams,
  ): Promise<CouncilTerminalFidelityAssessment> {
    const { workspaceKey, scope: cleanScope } = normalizeScope(scope);
    const res = await this.requestScoped(
      COUNCIL_RPC_METHODS.evaluateTerminalFidelity,
      {
        ...cleanScope, classificationInput: params.classificationInput,
        ...(params.modelId !== undefined ? { modelId: params.modelId } : {}),
        ...(params.autonomousShellMode !== undefined ? { autonomousShellMode: params.autonomousShellMode } : {}),
        ...(params.traceId !== undefined ? { traceId: params.traceId } : {}),
      },
      councilEvaluateTerminalFidelityResultSchema,
      workspaceKey,
    );
    return res.assessment;
  }

  async switchLocalModel(
    scope: CouncilWorkspaceScope,
    target: CouncilLocalModelTargetInput,
    expectedRevision: number,
    traceId?: string,
  ): Promise<CouncilLiveModelRouteSummary> {
    const { workspaceKey, scope: cleanScope } = normalizeScope(scope);
    const res = await this.requestScoped(
      COUNCIL_RPC_METHODS.switchLocalModel,
      { ...cleanScope, target, expectedRevision, ...(traceId !== undefined ? { traceId } : {}) },
      councilSwitchLocalModelResultSchema,
      workspaceKey,
    );
    return res.route;
  }

  async sanitizeSessionImport(params: CouncilSanitizeSessionImportParams): Promise<CouncilSanitizeSessionImportResult> {
    const { workspaceKey, scope: cleanScope } = normalizeScope(params);
    return this.requestScoped(
      COUNCIL_RPC_METHODS.sanitizeSessionImport,
      {
        ...cleanScope, source: params.source,
        ...(params.origin !== undefined ? { origin: params.origin } : {}),
        ...(params.traceId !== undefined ? { traceId: params.traceId } : {}),
      },
      councilSanitizeSessionImportResultSchema,
      workspaceKey,
    );
  }

  async assembleFimContext(params: CouncilAssembleFimContextParams): Promise<CouncilAssembleFimContextResult> {
    const { workspaceKey, scope: cleanScope } = normalizeRetrievalScope(params);
    return this.requestScoped(COUNCIL_RPC_METHODS.assembleFimContext, { ...params, ...cleanScope }, councilAssembleFimContextResultSchema, workspaceKey);
  }

  async validateAgentLocatorPath(params: CouncilValidateAgentLocatorPathParams): Promise<CouncilValidateAgentLocatorPathResult> {
    const { workspaceKey, scope: cleanScope } = normalizeRetrievalScope(params);
    return this.requestScoped(COUNCIL_RPC_METHODS.validateAgentLocatorPath, { ...params, ...cleanScope }, councilValidateAgentLocatorPathResultSchema, workspaceKey);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.detachTransportNotificationSubscription();
    for (const bucket of this.listenersByWorkspace.values()) {
      for (const entry of bucket) entry.active = false;
    }
    this.listenersByWorkspace.clear();
    this.emittingWorkspaces.clear();
    this.totalSubscriberCount = 0;
  }

  private assertActive(): void {
    if (this.disposed) {
      throw new CouncilRpcError(COUNCIL_RPC_ERROR_CODES.RUNTIME_DISPOSED, "CouncilRuntimeClient has been disposed.", { kind: "runtime_disposed" });
    }
  }

  private async requestScoped<T extends { readonly workspaceKey: string }>(
    method: string,
    params: unknown,
    schema: SafeParseSchema<T>,
    expectedWorkspaceKey: string,
  ): Promise<T> {
    this.assertActive();
    let raw: unknown;
    try {
      raw = await this.transport.request(method, params);
    } catch (error) {
      throw toRpcError(error);
    }
    this.assertActive();
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw new CouncilRpcError(COUNCIL_RPC_ERROR_CODES.INTERNAL_ERROR, `Invalid council RPC response payload for ${method}.`, {
        kind: "invalid_response", issues: formatCouncilZodIssues(parsed.error),
      });
    }
    if (parsed.data.workspaceKey !== expectedWorkspaceKey) {
      throw new CouncilRpcError(COUNCIL_RPC_ERROR_CODES.INTERNAL_ERROR, `Cross-workspace response rejected for ${method}.`, {
        kind: "workspace_mismatch",
      });
    }
    return parsed.data;
  }

  private ensureTransportNotificationSubscription(): void {
    if (this.disposed || this.unsubscribeTransport !== null) return;
    this.unsubscribeTransport = this.transport.onNotification((method, params) => {
      this.handleNotification(method, params);
    });
  }

  private detachTransportNotificationSubscription(): void {
    const unsub = this.unsubscribeTransport;
    this.unsubscribeTransport = null;
    if (unsub) {
      try { unsub(); } catch { /* ignore transport teardown failure */ }
    }
  }

  private handleNotification(method: string, params: unknown): void {
    if (this.disposed || method !== COUNCIL_RPC_NOTIFICATIONS.snapshotChanged) return;
    const parsed = councilSnapshotChangedNotificationSchema.safeParse(params);
    if (!parsed.success) return;
    const { workspaceKey, snapshot } = parsed.data;
    if (snapshot.workspaceKey !== workspaceKey || this.emittingWorkspaces.has(workspaceKey)) return;
    const bucket = this.listenersByWorkspace.get(workspaceKey);
    if (!bucket || bucket.size === 0) return;

    this.emittingWorkspaces.add(workspaceKey);
    try {
      for (const entry of [...bucket]) {
        if (!entry.active || this.disposed || snapshot.revision <= entry.lastDeliveredRevision) continue;
        entry.lastDeliveredRevision = snapshot.revision;
        try { entry.listener(snapshot); }
        catch (error) { this.onListenerError?.(workspaceKey, error); }
      }
    } finally {
      this.emittingWorkspaces.delete(workspaceKey);
    }
  }
}

export function createCouncilRuntimeClient(options: CouncilRuntimeClientOptions): CouncilRuntimeClient {
  return new CouncilRuntimeClient(options);
}
