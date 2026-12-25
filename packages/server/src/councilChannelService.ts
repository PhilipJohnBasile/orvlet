// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * ChannelServer-compatible ICouncilChannelService adapter over single-owner ICouncilHostRuntime
 * reusing CouncilRpcRouter's Zod v4 validation and secret redaction
 * (specs/council-r7-seat2-live-desktop-wiring.md).
 */
import {
  COUNCIL_RPC_ERROR_CODES,
  COUNCIL_RPC_METHODS,
  CouncilRpcError,
  Emitter,
  councilSnapshotChangedNotificationSchema,
  councilWorkspaceScopeSchema,
  formatCouncilZodIssues,
  resolveCouncilWorkspaceKey,
  type CouncilAssembleFimContextResult,
  type CouncilSanitizeSessionImportResult,
  type CouncilSnapshotChangedNotification,
  type CouncilValidateAgentLocatorPathResult,
  type CouncilWorkspaceScope,
  type CouncilWorkspaceSnapshot,
  type Event,
} from "@orvlet/rpc";
import type {
  CouncilEvaluateFleetCapacityResult,
  CouncilEvaluatePowerBudgetResult,
  CouncilEvaluateTerminalFidelityResult,
  CouncilRouteEffortResult,
  CouncilSwitchLocalModelResult,
  ICouncilChannelService,
} from "@orvlet/services/council-channel";
import { createServiceLogger, type ServiceLogger } from "@orvlet/services/logger/serviceLogger";
import type { CouncilHostWorkspaceScope, ICouncilHostRuntime } from "./councilHostRuntime.js";
import { createCouncilRpcRouter, type CouncilRpcRouter } from "./councilRpcRouter.js";

export interface CouncilChannelServiceOptions {
  readonly runtime: ICouncilHostRuntime;
  readonly logger?: ServiceLogger;
}

export interface CouncilChannelServiceHandle {
  readonly service: ICouncilChannelService;
  readonly router: CouncilRpcRouter;
  isDisposed(): boolean;
  dispose(): void;
}

function toScope(scope: CouncilWorkspaceScope): CouncilHostWorkspaceScope {
  const workspaceIdentity = scope.workspaceIdentity?.trim();
  return workspaceIdentity
    ? { workspacePath: scope.workspacePath, workspaceIdentity }
    : { workspacePath: scope.workspacePath };
}

export function createCouncilChannelService(
  options: CouncilChannelServiceOptions,
): CouncilChannelServiceHandle {
  const logger = options.logger ?? createServiceLogger("CouncilChannelService");
  const router = createCouncilRpcRouter({ runtime: options.runtime, logger });
  const dynamicCleanups = new Set<() => void>();
  let routerUnsub: (() => void) | null = null;
  let disposed = false;

  const snapshotEmitter = new Emitter<CouncilSnapshotChangedNotification>({
    onWillAddFirstListener: () => {
      if (disposed || router.isDisposed() || options.runtime.isDisposed()) return;
      routerUnsub = router.onNotification((_method, notification) => {
        if (!disposed) snapshotEmitter.fire(notification);
      });
    },
    onDidRemoveLastListener: () => {
      const unsub = routerUnsub;
      routerUnsub = null;
      unsub?.();
    },
  });

  function assertActive(): void {
    if (disposed || router.isDisposed() || options.runtime.isDisposed()) {
      throw new CouncilRpcError(
        COUNCIL_RPC_ERROR_CODES.RUNTIME_DISPOSED,
        "Council channel service has been disposed.",
        { kind: "runtime_disposed" },
      );
    }
  }

  function onDynamicSnapshotChanged(
    rawScope: CouncilWorkspaceScope,
  ): Event<CouncilSnapshotChangedNotification> {
    assertActive();
    const parsed = councilWorkspaceScopeSchema.safeParse(rawScope);
    if (!parsed.success) {
      throw new CouncilRpcError(
        COUNCIL_RPC_ERROR_CODES.INVALID_PARAMS,
        "Invalid params for council.onDynamicSnapshotChanged.",
        { kind: "invalid_params", issues: formatCouncilZodIssues(parsed.error) },
      );
    }
    const cleanScope = toScope(parsed.data);
    const workspaceKey = resolveCouncilWorkspaceKey(cleanScope);
    let unsubRuntime: (() => void) | null = null;
    let lastEmittedRevision = -1;
    let emitting = false;
    let cleanedUp = false;

    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      dynamicCleanups.delete(cleanup);
      const unsub = unsubRuntime;
      unsubRuntime = null;
      if (unsub) {
        try { unsub(); } catch { /* ignore already-disposed runtime listener */ }
      }
      scopedEmitter.dispose();
    };

    const scopedEmitter = new Emitter<CouncilSnapshotChangedNotification>({
      onWillAddFirstListener: () => {
        if (disposed || options.runtime.isDisposed()) return;
        dynamicCleanups.add(cleanup);
        unsubRuntime = options.runtime.subscribeWorkspace(cleanScope, (snapshot) => {
          if (
            disposed ||
            cleanedUp ||
            snapshot.workspaceKey !== workspaceKey ||
            emitting ||
            snapshot.revision <= lastEmittedRevision
          ) {
            return;
          }
          const validated = councilSnapshotChangedNotificationSchema.safeParse({
            workspaceKey,
            snapshot,
          });
          if (!validated.success) return;
          lastEmittedRevision = validated.data.snapshot.revision;
          emitting = true;
          try { scopedEmitter.fire(validated.data); }
          finally { emitting = false; }
        });
      },
      onDidRemoveLastListener: cleanup,
    });

    return scopedEmitter.event;
  }

  const service: ICouncilChannelService = {
    getWorkspaceSnapshot: (params) =>
      router.handleRequest(COUNCIL_RPC_METHODS.getWorkspaceSnapshot, params) as Promise<CouncilWorkspaceSnapshot>,
    evaluatePowerBudget: (params) =>
      router.handleRequest(COUNCIL_RPC_METHODS.evaluatePowerBudget, params) as Promise<CouncilEvaluatePowerBudgetResult>,
    evaluateFleetCapacity: (params) =>
      router.handleRequest(COUNCIL_RPC_METHODS.evaluateFleetCapacity, params) as Promise<CouncilEvaluateFleetCapacityResult>,
    routeEffort: (params) =>
      router.handleRequest(COUNCIL_RPC_METHODS.routeEffort, params) as Promise<CouncilRouteEffortResult>,
    evaluateTerminalFidelity: (params) =>
      router.handleRequest(COUNCIL_RPC_METHODS.evaluateTerminalFidelity, params) as Promise<CouncilEvaluateTerminalFidelityResult>,
    switchLocalModel: (params) =>
      router.handleRequest(COUNCIL_RPC_METHODS.switchLocalModel, params) as Promise<CouncilSwitchLocalModelResult>,
    sanitizeSessionImport: (params) =>
      router.handleRequest(COUNCIL_RPC_METHODS.sanitizeSessionImport, params) as Promise<CouncilSanitizeSessionImportResult>,
    assembleFimContext: (params) =>
      router.handleRequest(COUNCIL_RPC_METHODS.assembleFimContext, params) as Promise<CouncilAssembleFimContextResult>,
    validateAgentLocatorPath: (params) =>
      router.handleRequest(COUNCIL_RPC_METHODS.validateAgentLocatorPath, params) as Promise<CouncilValidateAgentLocatorPathResult>,
    onSnapshotChanged: snapshotEmitter.event,
    onDynamicSnapshotChanged,
  };

  return {
    service,
    router,
    isDisposed: () => disposed,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      for (const cleanup of [...dynamicCleanups]) cleanup();
      dynamicCleanups.clear();
      const unsub = routerUnsub;
      routerUnsub = null;
      unsub?.();
      snapshotEmitter.dispose();
      router.dispose();
    },
  };
}
