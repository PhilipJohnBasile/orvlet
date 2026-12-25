// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/** Browser-safe ChannelClient / ICouncilChannelService adapter (specs/council-r7-seat2-live-desktop-wiring.md). */
import {
  COUNCIL_RPC_ERROR_CODES, COUNCIL_RPC_METHODS, COUNCIL_RPC_NOTIFICATIONS, CouncilRpcError, ProxyChannel,
  councilRpcErrorObjectSchema, councilSnapshotChangedNotificationSchema, councilWorkspaceScopeSchema,
  formatCouncilZodIssues, isCouncilRpcError, resolveCouncilWorkspaceKey,
  type CouncilAssembleFimContextParams, type CouncilAssembleFimContextResult,
  type CouncilFleetCapacityPlanResult, type CouncilLiveModelRouteSummary, type CouncilLocalModelTargetInput,
  type CouncilPowerBudgetDecision, type CouncilPowerTelemetryInput, type CouncilRouteEffortResult,
  type CouncilSanitizeSessionImportParams,
  type CouncilSanitizeSessionImportResult, type CouncilTerminalFidelityAssessment,
  type CouncilValidateAgentLocatorPathParams, type CouncilValidateAgentLocatorPathResult,
  type CouncilWorkspaceScope, type CouncilWorkspaceSnapshot, type IChannelClient, type IDisposable,
} from "@orvlet/rpc";
import {
  ICouncilChannelService, type CouncilEvaluateFleetCapacityRequest, type CouncilEvaluatePowerBudgetRequest,
  type CouncilEvaluateTerminalFidelityRequest, type CouncilRouteEffortRequest, type CouncilSwitchLocalModelRequest,
} from "@orvlet/services/council-channel";
import {
  CouncilRuntimeClient, type CouncilRpcNotificationHandler, type CouncilRpcTransport,
  type CouncilRuntimeClientOptions, type CouncilWorkspaceSnapshotListener,
  type EvaluateCouncilPowerOptions, type EvaluateCouncilTerminalFidelityParams, type RouteCouncilEffortOptions,
} from "./councilRuntimeClient.js";

const DISCONNECTED_PROXY_PROBE_KEY = "__orvletCouncilChannelProbe__";

export interface CouncilChannelClientOptions {
  readonly onListenerError?: CouncilRuntimeClientOptions["onListenerError"];
}

function normalizeChannelError(error: unknown): CouncilRpcError {
  if (isCouncilRpcError(error)) return error;
  if (typeof error === "object" && error !== null) {
    const rec = error as Record<string, unknown>;
    const candidate = {
      code: rec.code,
      message: typeof rec.message === "string" ? rec.message : "Council channel RPC error.",
      ...(rec.data !== undefined ? { data: rec.data } : {}),
    };
    const parsed = councilRpcErrorObjectSchema.safeParse(candidate);
    if (parsed.success) return new CouncilRpcError(parsed.data.code, parsed.data.message, parsed.data.data);
    if (typeof rec.message === "string" && /\bdisposed\b/iu.test(rec.message)) {
      return new CouncilRpcError(COUNCIL_RPC_ERROR_CODES.RUNTIME_DISPOSED, rec.message, { kind: "runtime_disposed" });
    }
  }
  return new CouncilRpcError(
    COUNCIL_RPC_ERROR_CODES.INTERNAL_ERROR,
    error instanceof Error ? error.message : "Council channel transport request failed.",
    { kind: "transport_error" },
  );
}

export function createCouncilChannelServiceProxy(channelClient: IChannelClient): ICouncilChannelService {
  return ProxyChannel.toService<ICouncilChannelService>(channelClient.getChannel(ICouncilChannelService.channelName));
}

function isChannelClient(value: unknown): value is IChannelClient {
  if (!value || typeof value !== "object") return false;
  let probe: unknown;
  try { probe = Reflect.get(value, DISCONNECTED_PROXY_PROBE_KEY); }
  catch { return false; }
  return probe === undefined && typeof (value as Partial<IChannelClient>).getChannel === "function";
}

export function isCouncilChannelService(value: unknown): value is ICouncilChannelService {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<ICouncilChannelService>;
  return (
    typeof candidate.getWorkspaceSnapshot === "function" &&
    typeof candidate.evaluatePowerBudget === "function" &&
    typeof candidate.evaluateFleetCapacity === "function" &&
    typeof candidate.routeEffort === "function" &&
    typeof candidate.evaluateTerminalFidelity === "function" &&
    typeof candidate.switchLocalModel === "function" &&
    typeof candidate.sanitizeSessionImport === "function" &&
    typeof candidate.assembleFimContext === "function" &&
    typeof candidate.validateAgentLocatorPath === "function" &&
    typeof candidate.onSnapshotChanged === "function"
  );
}

/** Resolves ICouncilChannelService from an accessor/ServiceCollection/IChannelClient; rejects catch-all disconnected proxies. */
export function resolveCouncilChannelServiceFromAccessor(accessor: unknown): ICouncilChannelService | null {
  if (!accessor || typeof accessor !== "object") return null;
  let probe: unknown;
  try { probe = Reflect.get(accessor, DISCONNECTED_PROXY_PROBE_KEY); }
  catch { return null; }
  if (typeof probe === "object" && probe !== null) return null;

  const rec = accessor as Record<string, unknown>;
  if (probe === undefined) {
    if (typeof rec.getChannel === "function") return createCouncilChannelServiceProxy(accessor as IChannelClient);
    if (typeof rec.getOptional === "function") {
      const found = (rec.getOptional as (desc: typeof ICouncilChannelService) => unknown)(ICouncilChannelService);
      if (isCouncilChannelService(found)) return found;
    }
    if (isCouncilChannelService(rec.councilChannelService)) return rec.councilChannelService;
    if (isCouncilChannelService(rec.councilRuntimeService)) return rec.councilRuntimeService;
    const nestedClient = rec.channelClient;
    if (nestedClient && typeof nestedClient === "object" && typeof (nestedClient as Partial<IChannelClient>).getChannel === "function") {
      return createCouncilChannelServiceProxy(nestedClient as IChannelClient);
    }
  }
  return isCouncilChannelService(accessor) ? accessor : null;
}

export function createCouncilChannelRpcTransport(channelService: ICouncilChannelService): CouncilRpcTransport {
  async function request(method: string, params: unknown): Promise<unknown> {
    try {
      switch (method) {
        case COUNCIL_RPC_METHODS.getWorkspaceSnapshot: return await channelService.getWorkspaceSnapshot(params as CouncilWorkspaceScope);
        case COUNCIL_RPC_METHODS.evaluatePowerBudget: return await channelService.evaluatePowerBudget(params as CouncilEvaluatePowerBudgetRequest);
        case COUNCIL_RPC_METHODS.evaluateFleetCapacity: return await channelService.evaluateFleetCapacity(params as CouncilEvaluateFleetCapacityRequest);
        case COUNCIL_RPC_METHODS.routeEffort: return await channelService.routeEffort(params as CouncilRouteEffortRequest);
        case COUNCIL_RPC_METHODS.evaluateTerminalFidelity: return await channelService.evaluateTerminalFidelity(params as CouncilEvaluateTerminalFidelityRequest);
        case COUNCIL_RPC_METHODS.switchLocalModel: return await channelService.switchLocalModel(params as CouncilSwitchLocalModelRequest);
        case COUNCIL_RPC_METHODS.sanitizeSessionImport: return await channelService.sanitizeSessionImport(params as CouncilSanitizeSessionImportParams);
        case COUNCIL_RPC_METHODS.assembleFimContext: return await channelService.assembleFimContext(params as CouncilAssembleFimContextParams);
        case COUNCIL_RPC_METHODS.validateAgentLocatorPath: return await channelService.validateAgentLocatorPath(params as CouncilValidateAgentLocatorPathParams);
        default: throw new CouncilRpcError(COUNCIL_RPC_ERROR_CODES.METHOD_NOT_FOUND, `Unknown council RPC method: ${method}`, { kind: "method_not_found" });
      }
    } catch (error) { throw normalizeChannelError(error); }
  }
  return {
    request,
    onNotification(handler: CouncilRpcNotificationHandler): () => void {
      const disposable = channelService.onSnapshotChanged((n) => handler(COUNCIL_RPC_NOTIFICATIONS.snapshotChanged, n));
      return () => { disposable.dispose(); };
    },
  };
}

export class CouncilChannelClient {
  private readonly channelService: ICouncilChannelService;
  private readonly inner: CouncilRuntimeClient;
  private readonly onListenerError: CouncilChannelClientOptions["onListenerError"];
  private readonly dynamicDisposables = new Set<IDisposable>();

  constructor(source: ICouncilChannelService | IChannelClient, options: CouncilChannelClientOptions = {}) {
    const channelService = isChannelClient(source)
      ? createCouncilChannelServiceProxy(source)
      : source;
    this.channelService = channelService;
    this.onListenerError = options.onListenerError;
    this.inner = new CouncilRuntimeClient({
      transport: createCouncilChannelRpcTransport(channelService),
      onListenerError: options.onListenerError,
    });
  }

  isDisposed(): boolean { return this.inner.isDisposed(); }

  subscribe(scope: CouncilWorkspaceScope, listener: CouncilWorkspaceSnapshotListener): () => void {
    if (this.inner.isDisposed()) {
      throw new CouncilRpcError(COUNCIL_RPC_ERROR_CODES.RUNTIME_DISPOSED, "CouncilChannelClient has been disposed.", { kind: "runtime_disposed" });
    }
    const parsedScope = councilWorkspaceScopeSchema.safeParse({
      workspacePath: scope.workspacePath,
      ...(scope.workspaceIdentity !== undefined ? { workspaceIdentity: scope.workspaceIdentity } : {}),
    });
    if (!parsedScope.success) {
      throw new CouncilRpcError(COUNCIL_RPC_ERROR_CODES.INVALID_PARAMS, "Invalid workspace scope.", {
        kind: "invalid_params", issues: formatCouncilZodIssues(parsedScope.error),
      });
    }
    const identity = parsedScope.data.workspaceIdentity?.trim();
    const cleanScope: CouncilWorkspaceScope = identity
      ? { workspacePath: parsedScope.data.workspacePath, workspaceIdentity: identity }
      : { workspacePath: parsedScope.data.workspacePath };
    if (typeof this.channelService.onDynamicSnapshotChanged !== "function") {
      return this.inner.subscribe(cleanScope, listener);
    }
    const workspaceKey = resolveCouncilWorkspaceKey(cleanScope);
    let active = true;
    let lastDeliveredRevision = -1;
    let emitting = false;
    const disposable = this.channelService.onDynamicSnapshotChanged(cleanScope)((raw) => {
      if (!active || this.inner.isDisposed() || emitting) return;
      const parsed = councilSnapshotChangedNotificationSchema.safeParse(raw);
      if (!parsed.success || parsed.data.workspaceKey !== workspaceKey || parsed.data.snapshot.workspaceKey !== workspaceKey) return;
      if (parsed.data.snapshot.revision <= lastDeliveredRevision) return;
      lastDeliveredRevision = parsed.data.snapshot.revision;
      emitting = true;
      try { listener(parsed.data.snapshot); }
      catch (error) { this.onListenerError?.(workspaceKey, error); }
      finally { emitting = false; }
    });
    this.dynamicDisposables.add(disposable);
    return () => {
      if (!active) return;
      active = false;
      this.dynamicDisposables.delete(disposable);
      disposable.dispose();
    };
  }

  getWorkspaceSnapshot(scope: CouncilWorkspaceScope): Promise<CouncilWorkspaceSnapshot> { return this.inner.getWorkspaceSnapshot(scope); }
  evaluatePowerTelemetry(scope: CouncilWorkspaceScope, input: CouncilPowerTelemetryInput, options?: EvaluateCouncilPowerOptions): Promise<CouncilPowerBudgetDecision> { return this.inner.evaluatePowerTelemetry(scope, input, options); }
  planFleetCapacity(scope: CouncilWorkspaceScope, input: unknown, traceId?: string): Promise<CouncilFleetCapacityPlanResult> { return this.inner.planFleetCapacity(scope, input, traceId); }
  routeEffort(scope: CouncilWorkspaceScope, input: unknown, options?: RouteCouncilEffortOptions): Promise<CouncilRouteEffortResult> { return this.inner.routeEffort(scope, input, options); }
  evaluateTerminalFidelity(scope: CouncilWorkspaceScope, params: EvaluateCouncilTerminalFidelityParams): Promise<CouncilTerminalFidelityAssessment> { return this.inner.evaluateTerminalFidelity(scope, params); }
  switchLocalModel(scope: CouncilWorkspaceScope, target: CouncilLocalModelTargetInput, expectedRevision: number, traceId?: string): Promise<CouncilLiveModelRouteSummary> { return this.inner.switchLocalModel(scope, target, expectedRevision, traceId); }
  sanitizeSessionImport(params: CouncilSanitizeSessionImportParams): Promise<CouncilSanitizeSessionImportResult> { return this.inner.sanitizeSessionImport(params); }
  assembleFimContext(params: CouncilAssembleFimContextParams): Promise<CouncilAssembleFimContextResult> { return this.inner.assembleFimContext(params); }
  validateAgentLocatorPath(params: CouncilValidateAgentLocatorPathParams): Promise<CouncilValidateAgentLocatorPathResult> { return this.inner.validateAgentLocatorPath(params); }

  dispose(): void {
    for (const disposable of [...this.dynamicDisposables]) {
      try { disposable.dispose(); } catch { /* ignore teardown failure */ }
    }
    this.dynamicDisposables.clear();
    this.inner.dispose();
  }
}

export function createCouncilChannelClient(
  source: ICouncilChannelService | IChannelClient,
  options?: CouncilChannelClientOptions,
): CouncilChannelClient {
  return new CouncilChannelClient(source, options);
}
