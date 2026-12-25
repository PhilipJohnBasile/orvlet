// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/** Typed JSON-RPC 2.0 router over ICouncilHostRuntime with Zod v4 validation and loop-safe snapshot push (specs/council-r6-seat4-council-rpc-and-renderer-mount.md). */
import {
  COUNCIL_RPC_ERROR_CODES, COUNCIL_RPC_METHODS, COUNCIL_RPC_METHOD_SCHEMAS, COUNCIL_RPC_NOTIFICATIONS,
  CouncilRpcError, councilAssembleFimContextParamsSchema, councilAssembleFimContextResultSchema,
  councilEvaluateFleetCapacityParamsSchema, councilEvaluateFleetCapacityResultSchema,
  councilEvaluatePowerBudgetParamsSchema, councilEvaluatePowerBudgetResultSchema,
  councilEvaluateTerminalFidelityParamsSchema, councilEvaluateTerminalFidelityResultSchema,
  councilRouteEffortParamsSchema, councilRouteEffortResultSchema,
  councilGetWorkspaceSnapshotParamsSchema, councilGetWorkspaceSnapshotResultSchema,
  councilRetrievalScopeSchema, councilRpcJsonRpcRequestSchema,
  councilSanitizeSessionImportParamsSchema, councilSanitizeSessionImportResultSchema,
  councilSnapshotChangedNotificationSchema, councilSwitchLocalModelParamsSchema,
  councilSwitchLocalModelResultSchema, councilValidateAgentLocatorPathParamsSchema,
  councilValidateAgentLocatorPathResultSchema, formatCouncilZodIssues, isCouncilRpcError,
  resolveCouncilWorkspaceKey, type CouncilRpcJsonRpcResponse, type CouncilRpcMethod,
  type CouncilSnapshotChangedNotification,
} from "@orvlet/rpc";
import { createServiceLogger, type ServiceLogger } from "@orvlet/services/logger/serviceLogger";
import { NativeRetrievalError } from "@orvlet/services/retrieval/nativeRetrievalBridgeService";
import type { TraceId } from "@orvlet/shared";
import type { z } from "zod";
import type { CouncilHostWorkspaceScope, CouncilHostWorkspaceSnapshot, ICouncilHostRuntime } from "./councilHostRuntime.js";

export type CouncilRpcNotificationSink = (
  method: typeof COUNCIL_RPC_NOTIFICATIONS.snapshotChanged,
  params: CouncilSnapshotChangedNotification,
) => void;

export interface CouncilRpcRouterOptions {
  readonly runtime: ICouncilHostRuntime;
  readonly onNotification?: CouncilRpcNotificationSink;
  readonly logger?: ServiceLogger;
}

interface WatchedWorkspaceEntry {
  unsubscribe: () => void;
  lastEmittedRevision: number;
  emitting: boolean;
}

const KNOWN_METHODS = new Set<string>(Object.values(COUNCIL_RPC_METHODS));
const SECRET_TOKEN_RE = /\b(?:Bearer\s+\S+|sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{8,})\b/giu;
const SECRET_KV_RE = /\b(?:authorization|x-api-key|api[_-]?key|token|secret|password)\s*[:=]\s*[^\s,;]+/giu;

function sanitizeText(raw: string): string {
  return raw.replace(SECRET_KV_RE, "[redacted]").replace(SECRET_TOKEN_RE, "[redacted]").slice(0, 512);
}

function parseParams<TSchema extends z.ZodType>(schema: TSchema, rawParams: unknown, method: string): z.infer<TSchema> {
  const parsed = schema.safeParse(rawParams);
  if (!parsed.success) {
    throw new CouncilRpcError(
      COUNCIL_RPC_ERROR_CODES.INVALID_PARAMS,
      `Invalid params for ${method}.`,
      { kind: "invalid_params", issues: formatCouncilZodIssues(parsed.error) },
    );
  }
  return parsed.data;
}

function toScope(scope: { readonly workspacePath: string; readonly workspaceIdentity?: string }): CouncilHostWorkspaceScope {
  const workspaceIdentity = scope.workspaceIdentity?.trim();
  return workspaceIdentity ? { workspacePath: scope.workspacePath, workspaceIdentity } : { workspacePath: scope.workspacePath };
}

export class CouncilRpcRouter {
  private readonly runtime: ICouncilHostRuntime;
  private readonly logger: ServiceLogger;
  private readonly notificationSinks = new Set<CouncilRpcNotificationSink>();
  private readonly watchedWorkspaces = new Map<string, WatchedWorkspaceEntry>();
  private disposed = false;

  constructor(options: CouncilRpcRouterOptions) {
    this.runtime = options.runtime;
    this.logger = options.logger ?? createServiceLogger("CouncilRpcRouter");
    if (options.onNotification) this.notificationSinks.add(options.onNotification);
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  onNotification(sink: CouncilRpcNotificationSink): () => void {
    this.assertActive();
    this.notificationSinks.add(sink);
    return () => { this.notificationSinks.delete(sink); };
  }

  watchWorkspace(scope: CouncilHostWorkspaceScope): () => void {
    this.assertActive();
    const parsed = parseParams(councilRetrievalScopeSchema, scope, "council.watchWorkspace");
    const workspaceKey = resolveCouncilWorkspaceKey(parsed);
    this.ensureWorkspaceWatch(parsed, workspaceKey);
    return () => { this.unwatchWorkspace(workspaceKey); };
  }

  unwatchWorkspace(workspaceKey: string): boolean {
    const entry = this.watchedWorkspaces.get(workspaceKey);
    if (!entry) return false;
    this.watchedWorkspaces.delete(workspaceKey);
    entry.unsubscribe();
    return true;
  }

  async handleRequest(method: string, rawParams: unknown): Promise<unknown> {
    this.assertActive();
    if (!KNOWN_METHODS.has(method)) {
      throw new CouncilRpcError(
        COUNCIL_RPC_ERROR_CODES.METHOD_NOT_FOUND,
        `Unknown council RPC method: ${sanitizeText(method)}`,
        { kind: "method_not_found" },
      );
    }
    const typedMethod = method as CouncilRpcMethod;
    try {
      return await this.dispatch(typedMethod, rawParams);
    } catch (error) {
      const rpcError = this.mapError(typedMethod, error);
      this.logger.warn(undefined, `Council RPC '${typedMethod}' failed (code=${rpcError.code}): ${rpcError.message}`);
      throw rpcError;
    }
  }

  async handleJsonRpc(message: unknown): Promise<CouncilRpcJsonRpcResponse> {
    const parsed = councilRpcJsonRpcRequestSchema.safeParse(message);
    if (!parsed.success) {
      const err = new CouncilRpcError(
        COUNCIL_RPC_ERROR_CODES.INVALID_REQUEST,
        "Invalid JSON-RPC 2.0 council request envelope.",
        { kind: "invalid_request", issues: formatCouncilZodIssues(parsed.error) },
      );
      return { jsonrpc: "2.0", id: null, error: err.toErrorObject() };
    }
    const { id, method, params } = parsed.data;
    try {
      const result = await this.handleRequest(method, params);
      return { jsonrpc: "2.0", id, result };
    } catch (error) {
      const rpcError = isCouncilRpcError(error) ? error : this.mapError(method, error);
      return { jsonrpc: "2.0", id, error: rpcError.toErrorObject() };
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const entry of this.watchedWorkspaces.values()) {
      try { entry.unsubscribe(); } catch { /* ignore already-disposed runtime listeners */ }
    }
    this.watchedWorkspaces.clear();
    this.notificationSinks.clear();
    this.logger.info(undefined, "Disposed CouncilRpcRouter.");
  }

  private assertActive(): void {
    if (this.disposed) {
      throw new CouncilRpcError(COUNCIL_RPC_ERROR_CODES.RUNTIME_DISPOSED, "Council RPC router has been disposed.", { kind: "runtime_disposed" });
    }
    if (this.runtime.isDisposed()) {
      throw new CouncilRpcError(COUNCIL_RPC_ERROR_CODES.RUNTIME_DISPOSED, "Council host runtime has been disposed.", { kind: "runtime_disposed" });
    }
  }

  private ensureWorkspaceWatch(scope: CouncilHostWorkspaceScope, workspaceKey: string): void {
    if (this.disposed || this.runtime.isDisposed() || this.watchedWorkspaces.has(workspaceKey)) return;
    const entry: WatchedWorkspaceEntry = { unsubscribe: () => undefined, lastEmittedRevision: -1, emitting: false };
    this.watchedWorkspaces.set(workspaceKey, entry);
    try {
      entry.unsubscribe = this.runtime.subscribeWorkspace(toScope(scope), (snapshot) => {
        this.forwardSnapshot(workspaceKey, entry, snapshot);
      });
    } catch (error) {
      this.watchedWorkspaces.delete(workspaceKey);
      throw error;
    }
  }

  private forwardSnapshot(workspaceKey: string, entry: WatchedWorkspaceEntry, snapshot: CouncilHostWorkspaceSnapshot): void {
    if (this.disposed || snapshot.workspaceKey !== workspaceKey || this.notificationSinks.size === 0) return;
    if (entry.emitting || snapshot.revision <= entry.lastEmittedRevision) return;
    const validated = councilSnapshotChangedNotificationSchema.safeParse({ workspaceKey, snapshot });
    if (!validated.success) {
      this.logger.warn(undefined, `Dropped invalid council.snapshotChanged payload for '${workspaceKey}'.`);
      return;
    }
    entry.lastEmittedRevision = validated.data.snapshot.revision;
    entry.emitting = true;
    try {
      for (const sink of [...this.notificationSinks]) {
        try { sink(COUNCIL_RPC_NOTIFICATIONS.snapshotChanged, validated.data); }
        catch (error) {
          this.logger.warn(undefined, `Council notification sink failed for '${workspaceKey}': ${sanitizeText(error instanceof Error ? error.message : String(error))}`);
        }
      }
    } finally {
      entry.emitting = false;
    }
  }

  private async dispatch(method: CouncilRpcMethod, rawParams: unknown): Promise<unknown> {
    switch (method) {
      case COUNCIL_RPC_METHODS.getWorkspaceSnapshot: {
        const params = parseParams(councilGetWorkspaceSnapshotParamsSchema, rawParams, method);
        this.ensureWorkspaceWatch(params, resolveCouncilWorkspaceKey(params));
        return councilGetWorkspaceSnapshotResultSchema.parse(await this.runtime.getWorkspaceSnapshot(toScope(params)));
      }
      case COUNCIL_RPC_METHODS.evaluatePowerBudget: {
        const params = parseParams(councilEvaluatePowerBudgetParamsSchema, rawParams, method);
        this.ensureWorkspaceWatch(params, resolveCouncilWorkspaceKey(params));
        const res = await this.runtime.evaluatePowerAndFleet({
          ...toScope(params), powerTelemetry: params.telemetry,
          ...(params.configPatch !== undefined ? { powerConfigPatch: params.configPatch } : {}),
          ...(params.traceId !== undefined ? { traceId: params.traceId as TraceId } : {}),
        });
        if (!res.powerDecision) throw new CouncilRpcError(COUNCIL_RPC_ERROR_CODES.INTERNAL_ERROR, "Power budget evaluation produced no decision.", { kind: "internal_error" });
        return councilEvaluatePowerBudgetResultSchema.parse({ workspaceKey: res.workspaceKey, decision: res.powerDecision });
      }
      case COUNCIL_RPC_METHODS.evaluateFleetCapacity: {
        const params = parseParams(councilEvaluateFleetCapacityParamsSchema, rawParams, method);
        this.ensureWorkspaceWatch(params, resolveCouncilWorkspaceKey(params));
        const res = await this.runtime.evaluatePowerAndFleet({
          ...toScope(params), fleetCapacityInput: params.input,
          ...(params.traceId !== undefined ? { traceId: params.traceId as TraceId } : {}),
        });
        if (!res.fleetPlan) throw new CouncilRpcError(COUNCIL_RPC_ERROR_CODES.INTERNAL_ERROR, "Fleet capacity evaluation produced no plan.", { kind: "internal_error" });
        return councilEvaluateFleetCapacityResultSchema.parse({ workspaceKey: res.workspaceKey, plan: res.fleetPlan });
      }
      case COUNCIL_RPC_METHODS.routeEffort: {
        const params = parseParams(councilRouteEffortParamsSchema, rawParams, method);
        this.ensureWorkspaceWatch(params, resolveCouncilWorkspaceKey(params));
        const response = await this.runtime.routeEffort({
          ...toScope(params), input: params.input,
          ...(params.solvedAttempts !== undefined ? { solvedAttempts: params.solvedAttempts } : {}),
          ...(params.traceId !== undefined ? { traceId: params.traceId as TraceId } : {}),
        });
        return councilRouteEffortResultSchema.parse(response);
      }
      case COUNCIL_RPC_METHODS.evaluateTerminalFidelity: {
        const params = parseParams(councilEvaluateTerminalFidelityParamsSchema, rawParams, method);
        const workspaceKey = resolveCouncilWorkspaceKey(params);
        this.ensureWorkspaceWatch(params, workspaceKey);
        const assessment = await this.runtime.evaluateTerminalFidelity(toScope(params), {
          classificationInput: params.classificationInput,
          ...(params.modelId !== undefined ? { modelId: params.modelId } : {}),
          ...(params.autonomousShellMode !== undefined ? { autonomousShellMode: params.autonomousShellMode } : {}),
          ...(params.traceId !== undefined ? { traceId: params.traceId as TraceId } : {}),
        });
        return councilEvaluateTerminalFidelityResultSchema.parse({ workspaceKey, assessment });
      }
      case COUNCIL_RPC_METHODS.switchLocalModel: {
        const params = parseParams(councilSwitchLocalModelParamsSchema, rawParams, method);
        const workspaceKey = resolveCouncilWorkspaceKey(params);
        this.ensureWorkspaceWatch(params, workspaceKey);
        const route = await this.runtime.switchLocalModel(toScope(params), params.target, params.expectedRevision, params.traceId as TraceId | undefined);
        return councilSwitchLocalModelResultSchema.parse({ workspaceKey, route });
      }
      case COUNCIL_RPC_METHODS.sanitizeSessionImport: {
        const params = parseParams(councilSanitizeSessionImportParamsSchema, rawParams, method);
        this.ensureWorkspaceWatch(params, resolveCouncilWorkspaceKey(params));
        const response = await this.runtime.sanitizeSessionImport({
          ...toScope(params), source: params.source,
          ...(params.origin !== undefined ? { origin: params.origin } : {}),
          ...(params.traceId !== undefined ? { traceId: params.traceId as TraceId } : {}),
        });
        return councilSanitizeSessionImportResultSchema.parse(response);
      }
      case COUNCIL_RPC_METHODS.assembleFimContext: {
        const params = parseParams(councilAssembleFimContextParamsSchema, rawParams, method);
        this.ensureWorkspaceWatch(params, resolveCouncilWorkspaceKey(params));
        const response = await this.runtime.assembleFimContext({
          ...params, ...(params.traceId !== undefined ? { traceId: params.traceId as TraceId } : {}),
        });
        return councilAssembleFimContextResultSchema.parse(response);
      }
      case COUNCIL_RPC_METHODS.validateAgentLocatorPath: {
        const params = parseParams(councilValidateAgentLocatorPathParamsSchema, rawParams, method);
        this.ensureWorkspaceWatch(params, resolveCouncilWorkspaceKey(params));
        return councilValidateAgentLocatorPathResultSchema.parse(await this.runtime.validateAgentLocatorPath(params));
      }
    }
  }

  private mapError(method: string, error: unknown): CouncilRpcError {
    if (isCouncilRpcError(error)) return error;
    if (error instanceof NativeRetrievalError) {
      return new CouncilRpcError(COUNCIL_RPC_ERROR_CODES.RETRIEVAL_REFUSED, sanitizeText(error.message), { kind: "retrieval_refused", retrievalCode: error.code });
    }
    if (this.disposed || this.runtime.isDisposed() || (error instanceof Error && /\bdisposed\b/iu.test(error.message))) {
      return new CouncilRpcError(COUNCIL_RPC_ERROR_CODES.RUNTIME_DISPOSED, "Council host runtime has been disposed.", { kind: "runtime_disposed" });
    }
    if (method === COUNCIL_RPC_METHODS.switchLocalModel) {
      return new CouncilRpcError(COUNCIL_RPC_ERROR_CODES.MODEL_SWITCH_REFUSED, sanitizeText(error instanceof Error ? error.message : "Local model switch refused."), { kind: "model_switch_refused" });
    }
    return new CouncilRpcError(COUNCIL_RPC_ERROR_CODES.INTERNAL_ERROR, sanitizeText(error instanceof Error ? error.message : "Council RPC request failed."), { kind: "internal_error" });
  }
}

export function createCouncilRpcRouter(options: CouncilRpcRouterOptions): CouncilRpcRouter {
  return new CouncilRpcRouter(options);
}

export { COUNCIL_RPC_METHOD_SCHEMAS };
