// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Single-owner atomic local-model alias routing service
 * (specs/council-r2-wave-b3-service-wiring.md, ledger row #3388).
 *
 * Allows Codex CLI and local clients to target the stable `"orvlet-local"` alias
 * while hot-swapping the underlying local model mid-session without relaunch,
 * preserving in-flight turn snapshot immutability, generation/revision stale-switch
 * guards, and typed change events with zero secret exposure.
 */
import { Emitter, type Event } from "@orvlet/rpc";
import { resolveWorkspaceKey, type TraceId } from "@orvlet/shared";
import { LiveLocalModelRoute, type LocalModelTarget } from "@orvlet/shared/wave-a/websearch-bridge-and-live-switch";
import { createServiceDescriptor } from "#src/descriptors.js";
import { createServiceLogger, type ServiceLogger } from "#src/logger/serviceLogger.js";

export const DEFAULT_LOCAL_MODEL_ALIAS = "orvlet-local" as const;

export interface AliasRouteScope {
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
  readonly remoteSessionId?: string;
}

export type LiveModelTurnBinding = ReturnType<LiveLocalModelRoute["beginTurn"]>;

export interface LiveAliasRouteSummary {
  readonly alias: string;
  readonly modelId: string;
  readonly endpoint: string;
  readonly revision: number;
  readonly generation: number;
  readonly workspaceKey: string;
  readonly remoteSessionId?: string;
  readonly routeKey: string;
}

export interface LiveAliasTurnSnapshot {
  readonly alias: string;
  readonly generation: number;
  readonly workspaceKey: string;
  readonly remoteSessionId?: string;
  readonly routeKey: string;
  readonly binding: LiveModelTurnBinding;
}

export interface LiveModelAliasChangeEvent {
  readonly kind: "configured" | "switched" | "cleared";
  readonly workspaceKey: string;
  readonly remoteSessionId?: string;
  readonly routeKey: string;
  readonly alias: string;
  readonly generation: number;
  readonly revision: number;
  readonly previousModelId?: string;
  readonly modelId?: string;
  readonly endpoint?: string;
  readonly timestamp: string;
}

export interface ConfigureAliasRouteParams {
  readonly initial: LocalModelTarget;
  readonly alternatives?: readonly Pick<LocalModelTarget, "modelId" | "endpoint">[];
  readonly traceId?: TraceId;
}

export interface SwitchAliasModelParams {
  readonly target: LocalModelTarget;
  readonly expectedRevision: number;
  readonly expectedGeneration?: number;
  readonly traceId?: TraceId;
}

export interface ILiveModelAliasRouter {
  readonly onDidChange: Event<LiveModelAliasChangeEvent>;
  configureRoute(scope: AliasRouteScope, params: ConfigureAliasRouteParams): Promise<LiveAliasRouteSummary>;
  beginTurn(scope: AliasRouteScope, alias?: string, expectedGeneration?: number): Promise<LiveModelTurnBinding>;
  resolveTurnTarget(scope: AliasRouteScope, alias?: string, expectedGeneration?: number): Promise<LiveAliasTurnSnapshot>;
  switchModel(scope: AliasRouteScope, params: SwitchAliasModelParams): Promise<LiveAliasRouteSummary>;
  getSummary(scope: AliasRouteScope): Promise<LiveAliasRouteSummary | null>;
  resetRoute(scope: AliasRouteScope, traceId?: TraceId): Promise<boolean>;
  subscribe(scope: AliasRouteScope, listener: (event: LiveModelAliasChangeEvent) => void): () => void;
  dispose(): void;
}

export const ILiveModelAliasRouter = createServiceDescriptor<ILiveModelAliasRouter>("council:live-model-alias-router");

export interface LiveModelAliasRouterOptions {
  readonly now?: () => Date;
  readonly logger?: ServiceLogger;
}

interface RouteRecord {
  readonly route: LiveLocalModelRoute;
  readonly generation: number;
  readonly workspaceKey: string;
  readonly remoteSessionId?: string;
  readonly routeKey: string;
  summary: LiveAliasRouteSummary;
}

export function resolveAliasRouteKey(scope: AliasRouteScope): {
  readonly workspaceKey: string;
  readonly remoteSessionId?: string;
  readonly routeKey: string;
} {
  const workspaceKey = resolveWorkspaceKey(scope);
  const remoteSessionId = scope.remoteSessionId?.trim() || undefined;
  const routeKey = remoteSessionId ? `${workspaceKey}::session:${remoteSessionId}` : workspaceKey;
  return {
    workspaceKey,
    ...(remoteSessionId ? { remoteSessionId } : {}),
    routeKey,
  };
}

export class LiveModelAliasRouter implements ILiveModelAliasRouter {
  private readonly routes = new Map<string, RouteRecord>();
  private readonly generations = new Map<string, number>();
  private readonly scopedListeners = new Map<string, Set<(event: LiveModelAliasChangeEvent) => void>>();
  private readonly changeEmitter = new Emitter<LiveModelAliasChangeEvent>();
  private readonly now: () => Date;
  private readonly logger: ServiceLogger;
  private disposed = false;

  readonly onDidChange: Event<LiveModelAliasChangeEvent> = this.changeEmitter.event;

  constructor(options: LiveModelAliasRouterOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger ?? createServiceLogger("LiveModelAliasRouter");
  }

  async configureRoute(scope: AliasRouteScope, params: ConfigureAliasRouteParams): Promise<LiveAliasRouteSummary> {
    this.assertActive();
    const resolved = resolveAliasRouteKey(scope);
    const previous = this.routes.get(resolved.routeKey);
    const route = new LiveLocalModelRoute(params.initial, params.alternatives ?? []);
    const binding = route.beginTurn(route.alias);
    const generation = (this.generations.get(resolved.routeKey) ?? 0) + 1;
    this.generations.set(resolved.routeKey, generation);

    const summary: LiveAliasRouteSummary = Object.freeze({
      alias: route.alias,
      modelId: binding.modelId,
      endpoint: binding.endpoint,
      revision: binding.revision,
      generation,
      workspaceKey: resolved.workspaceKey,
      ...(resolved.remoteSessionId ? { remoteSessionId: resolved.remoteSessionId } : {}),
      routeKey: resolved.routeKey,
    });

    this.routes.set(resolved.routeKey, {
      route,
      generation,
      workspaceKey: resolved.workspaceKey,
      ...(resolved.remoteSessionId ? { remoteSessionId: resolved.remoteSessionId } : {}),
      routeKey: resolved.routeKey,
      summary,
    });

    this.logger.info(
      params.traceId,
      `Configured alias route '${resolved.routeKey}' (alias=${summary.alias}, model=${summary.modelId}, endpoint=${summary.endpoint}, gen=${generation}, rev=${summary.revision})`,
    );

    this.emitChange({
      kind: "configured",
      workspaceKey: resolved.workspaceKey,
      ...(resolved.remoteSessionId ? { remoteSessionId: resolved.remoteSessionId } : {}),
      routeKey: resolved.routeKey,
      alias: summary.alias,
      generation,
      revision: summary.revision,
      ...(previous ? { previousModelId: previous.summary.modelId } : {}),
      modelId: summary.modelId,
      endpoint: summary.endpoint,
      timestamp: this.now().toISOString(),
    });
    return summary;
  }

  async beginTurn(
    scope: AliasRouteScope,
    alias?: string,
    expectedGeneration?: number,
  ): Promise<LiveModelTurnBinding> {
    const snapshot = await this.resolveTurnTarget(scope, alias, expectedGeneration);
    return snapshot.binding;
  }

  async resolveTurnTarget(
    scope: AliasRouteScope,
    alias?: string,
    expectedGeneration?: number,
  ): Promise<LiveAliasTurnSnapshot> {
    this.assertActive();
    const { routeKey } = resolveAliasRouteKey(scope);
    const record = this.routes.get(routeKey);
    if (!record) {
      throw new Error(`No live local model route configured for '${routeKey}'.`);
    }
    if (expectedGeneration !== undefined && expectedGeneration !== record.generation) {
      throw new Error("Stale route generation.");
    }
    const targetAlias = alias ?? record.route.alias;
    const binding = record.route.beginTurn(targetAlias);
    return Object.freeze({
      alias: targetAlias,
      generation: record.generation,
      workspaceKey: record.workspaceKey,
      ...(record.remoteSessionId ? { remoteSessionId: record.remoteSessionId } : {}),
      routeKey: record.routeKey,
      binding,
    });
  }

  async switchModel(scope: AliasRouteScope, params: SwitchAliasModelParams): Promise<LiveAliasRouteSummary> {
    this.assertActive();
    const { routeKey } = resolveAliasRouteKey(scope);
    const record = this.routes.get(routeKey);
    if (!record) {
      throw new Error(`No live local model route configured for '${routeKey}'.`);
    }
    if (params.expectedGeneration !== undefined && params.expectedGeneration !== record.generation) {
      throw new Error("Stale route generation.");
    }

    const previousModelId = record.summary.modelId;
    const switched = record.route.switchTo(params.target, params.expectedRevision);
    const binding = record.route.beginTurn(switched.alias);
    const summary: LiveAliasRouteSummary = Object.freeze({
      alias: switched.alias,
      modelId: switched.modelId,
      endpoint: binding.endpoint,
      revision: switched.revision,
      generation: record.generation,
      workspaceKey: record.workspaceKey,
      ...(record.remoteSessionId ? { remoteSessionId: record.remoteSessionId } : {}),
      routeKey: record.routeKey,
    });
    record.summary = summary;

    this.logger.info(
      params.traceId,
      `Hot-swapped alias route '${routeKey}' (${previousModelId} -> ${summary.modelId}, gen=${record.generation}, rev=${summary.revision})`,
    );

    this.emitChange({
      kind: "switched",
      workspaceKey: record.workspaceKey,
      ...(record.remoteSessionId ? { remoteSessionId: record.remoteSessionId } : {}),
      routeKey: record.routeKey,
      alias: summary.alias,
      generation: record.generation,
      revision: summary.revision,
      previousModelId,
      modelId: summary.modelId,
      endpoint: summary.endpoint,
      timestamp: this.now().toISOString(),
    });
    return summary;
  }

  async getSummary(scope: AliasRouteScope): Promise<LiveAliasRouteSummary | null> {
    const { routeKey } = resolveAliasRouteKey(scope);
    return this.routes.get(routeKey)?.summary ?? null;
  }

  async resetRoute(scope: AliasRouteScope, traceId?: TraceId): Promise<boolean> {
    this.assertActive();
    const { routeKey } = resolveAliasRouteKey(scope);
    const existing = this.routes.get(routeKey);
    if (!existing) return false;
    this.routes.delete(routeKey);
    this.logger.info(traceId, `Cleared alias route '${routeKey}' (gen=${existing.generation})`);
    this.emitChange({
      kind: "cleared",
      workspaceKey: existing.workspaceKey,
      ...(existing.remoteSessionId ? { remoteSessionId: existing.remoteSessionId } : {}),
      routeKey: existing.routeKey,
      alias: existing.summary.alias,
      generation: existing.generation,
      revision: existing.summary.revision,
      previousModelId: existing.summary.modelId,
      timestamp: this.now().toISOString(),
    });
    return true;
  }

  subscribe(scope: AliasRouteScope, listener: (event: LiveModelAliasChangeEvent) => void): () => void {
    this.assertActive();
    const { routeKey } = resolveAliasRouteKey(scope);
    let bucket = this.scopedListeners.get(routeKey);
    if (!bucket) {
      bucket = new Set();
      this.scopedListeners.set(routeKey, bucket);
    }
    bucket.add(listener);
    return () => {
      const current = this.scopedListeners.get(routeKey);
      current?.delete(listener);
      if (current && current.size === 0) {
        this.scopedListeners.delete(routeKey);
      }
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.routes.clear();
    this.generations.clear();
    this.scopedListeners.clear();
    this.changeEmitter.dispose();
  }

  private assertActive(): void {
    if (this.disposed) {
      throw new Error("LiveModelAliasRouter has been disposed.");
    }
  }

  private emitChange(rawEvent: LiveModelAliasChangeEvent): void {
    const event = Object.freeze(rawEvent);
    this.changeEmitter.fire(event);
    const bucket = this.scopedListeners.get(event.routeKey);
    if (!bucket) return;
    for (const listener of [...bucket]) {
      try {
        listener(event);
      } catch (error) {
        this.logger.warn(
          undefined,
          `Alias route listener error for '${event.routeKey}': ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
}

export function createLiveModelAliasRouter(options: LiveModelAliasRouterOptions = {}): LiveModelAliasRouter {
  return new LiveModelAliasRouter(options);
}
