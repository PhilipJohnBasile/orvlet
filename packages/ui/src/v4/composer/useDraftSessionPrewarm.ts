/* oxlint-disable eslint(max-lines) -- draft prewarm creation, reuse, recycling, and primary ModelSelection must share one owner state machine; splitting across multiple files would make the StrictMode/transport lifecycle and cleanup changes harder to review. */
// Draft v4 draft session prewarming is
//
// Background: while no draft session exists, configuration was forced through the workspace-default previous RPC,
// buildWorkspaceState is built in full on every app start (140-798ms for the first one; the first one
// createSession: the v4 protocol retains the phase=draft session entity (pane-connected draft).
// The session service has a "meet" entity. -- This module builds one from the backend pane when the session is not tied
// draft session prewarm carrier: config writes the v4 CAS command to the session; the first sendText recycles it,
// If unused, it is cleaned up; in pure memory it does not disappear, only on CLI restart; the gateway isDraftSession filter guarantees it
// It doesn't get into a "new task" sessions-index in the sidebar.
//
// Structure: the lifecycle is cut into a pure controller startDraftSessionPrewarm (testable, with no React dependency),
// useDraftSessionPrewarm only handles the effect connection with owner-scoped binding and exposure.
import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import type { CommandAck, CommandType, SessionConfigState } from "@orvlet/shared/orvlet-protocol-v4";
import { logger } from "@/logger.js";

type DispatchCommand = (
  type: CommandType,
  payload: Record<string, unknown>,
  targetSessionId: string | null,
) => Promise<CommandAck>;

interface DraftPrewarmController {
  /** The first admission: the order has been issued but the ACK has not been received; dispose must not delete the session. */
  markPromotionPending(): void;
  /** The first sign of success (dispose no longer deletes the upgraded session). */
  markPromoted(): void;
  /** Session invalid (subscription error) / sendText rejected after signing (dispose does not deleteSession -- the session mostly no longer exists). */
  markDiscarded(): void;
  /**
   * End of lifecycle (effect cleanup / workspace switch / binding to the real session):
   * Built but not upgraded → deleteSession cleanup; creation still in flight → removed on ACK arrival.
   */
  dispose(): void;
}

/** Prewarm lifecycle, purely controller: create → onReady throws → dispose decides cleanup. */
function startDraftSessionPrewarm(params: {
  workspaceKey: string;
  dispatchCommand: DispatchCommand;
  onReady: (sessionId: string) => void;
  /** single-flight owner used to wait for a non-cancellable createSession Recommendation: Any success failure is only called once. */
  onSettled?: () => void;
  /** Preheat session initial config (The overall “last choice”, synchronized analysis; let the project first to be the overall, not flashing. */
  resolveInitialConfig?: () => Partial<SessionConfigState> | undefined;
}): DraftPrewarmController {
  const { workspaceKey, dispatchCommand, onReady, onSettled, resolveInitialConfig } = params;
  let disposed = false;
  let promotionState: "draft" | "pending" | "promoted" | "discarded" = "draft";
  let createdSessionId: string | null = null;

  const deleteCreatedSession = (sessionId: string) => {
    void dispatchCommand("deleteSession", {}, sessionId)
      .then((ack) => {
        if (ack.status !== "accepted" && ack.status !== "noop") {
          logger.warn("[v4-draft-prewarm] Cleanup preheat session denied", {
            sessionId,
            status: ack.status,
            reasonCode: ack.reasonCode ?? null,
          });
        }
      })
      .catch(() => {
        // Cleaning Failure: Memory Sessions Follow CLI The disappearance.
      });
  };

  const createPayload = () => {
    const createPayload: Record<string, unknown> = { workspaceId: workspaceKey };
    const initialConfig = resolveInitialConfig?.();
    if (initialConfig && Object.keys(initialConfig).length > 0) {
      // Preheat session frame is a global model ( CLI The association createSession.config), not flashing workspace Lack of province.
      createPayload.config = initialConfig;
    }
    return createPayload;
  };
  const dispatchCreateSession = () => {
    const createSessionPayload = createPayload();
    if (disposed) {
      return Promise.resolve(null);
    }
    return dispatchCommand("createSession", createSessionPayload, null);
  };
  const createSessionAck = dispatchCreateSession();
  void createSessionAck
    .then((ack) => {
      if (!ack) {
        return;
      }
      if (ack.status !== "accepted" || ack.result?.type !== "createSession") {
        logger.warn("[v4-draft-prewarm] createSession Rejected and returned without warming", {
          status: ack.status,
          reasonCode: ack.reasonCode ?? null,
          workspaceKey,
        });
        return;
      }
      createdSessionId = ack.result.sessionId;
      if (disposed) {
        // When very fast cutting the creation cannot be cancelled: ACK Remove it on the ground after arrival, and avoid remaining memory sessions.
        deleteCreatedSession(createdSessionId);
        return;
      }
      logger.info("[v4-draft-prewarm] draft session Preheating is ready", {
        sessionId: createdSessionId,
        workspaceKey,
      });
      onReady(createdSessionId);
    })
    .catch((error) => {
      logger.warn("[v4-draft-prewarm] createSession Failure and unprecedented return", {
        error: error instanceof Error ? error.message : String(error),
        workspaceKey,
      });
    })
    .finally(() => {
      onSettled?.();
    });

  return {
    markPromotionPending() {
      if (promotionState === "draft") {
        promotionState = "pending";
      }
    },
    markPromoted() {
      promotionState = "promoted";
    },
    markDiscarded() {
      if (promotionState !== "promoted") {
        promotionState = "discarded";
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      // Agent can be MCP During the initial period admission first and renderer still waiting ACK;
      // at this time owner cleanup If the normal draft Remove, it will close the already running execution adapter.
      // Only never started promotion of draft to be automatically recycled safely pending We have to wait for the original order.
      if (createdSessionId && promotionState === "draft") {
        deleteCreatedSession(createdSessionId);
      }
    },
  };
}

interface DraftSessionPrewarm {
  /** current workspace/transport generation Pre-heating is ready binding. */
  binding: DraftPrewarmBinding | null;
}

interface DraftPrewarmBinding {
  workspaceKey: string;
  sessionId: string;
  /** The first article admission Synchronize the life cycle before the order is issued; false stated binding It is no longer present owner. */
  beginPromotion(): boolean;
  /** Starting success after mark (blocking the cleaning path) deleteSession Upgraded session. */
  promote(): void;
  /** Subscribe errors / sendText Refused after being thrown; only influence the creation of the book binding of controller. */
  discard(): void;
}

interface DraftPrewarmSubscriber {
  invalidationVersion: number;
  onBinding: (binding: DraftPrewarmBinding | null) => void;
}

interface DraftPrewarmCurrent {
  invalidationVersion: number;
  controller: DraftPrewarmController;
  binding: DraftPrewarmBinding | null;
  settled: boolean;
  retiring: boolean;
  /** The present generation is the product of the last time avoided re-examination; 0 It is the first. */
  retryAttempt: number;
}

/**
 * Avoid probing the rate when createSession fails.
 *
 * When workspace-dispose triggers runtime recycling, an in-flight createSession gets
 * disposed as closed by the client; warning only once would permanently fall back to "return without pre-warming path", and the draft would never get a
 * sessionId, so the image always stalls at waitingSession (progress 0%). Recycling is instantaneous, and a retry a while later
 * succeeds, so escape with a limit instead of giving up.
 */
const PREWARM_RETRY_DELAYS_MS = [500, 1000, 2000];

/**
 * The same logic draft pane The Preheat Coordinator.
 *
 * createSession cannot be directly linked React effect on the example. effect cleanup can’t be cancelled
 * Contract request, new effect I will immediately send another one createSession; Agent The whole FIFO This is the same draft
 * Multiple slow creation fills. coordinator cross-synchronous rehearsal retains owner, and created in the old ACK Previously prevent the next generation from creating a team.
 */
class DraftSessionPrewarmCoordinator {
  private readonly subscribers = new Map<symbol, DraftPrewarmSubscriber>();
  private current: DraftPrewarmCurrent | null = null;
  private blockedInvalidationVersion: number | null = null;
  private cleanupTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private dispatchCommand: DispatchCommand;
  private resolveInitialConfig: (() => Partial<SessionConfigState> | undefined) | undefined;

  constructor(
    private readonly workspaceKey: string,
    dispatchCommand: DispatchCommand,
    resolveInitialConfig: (() => Partial<SessionConfigState> | undefined) | undefined,
    private readonly onEmpty: () => void,
  ) {
    this.dispatchCommand = dispatchCommand;
    this.resolveInitialConfig = resolveInitialConfig;
  }

  update(
    dispatchCommand: DispatchCommand,
    resolveInitialConfig: (() => Partial<SessionConfigState> | undefined) | undefined,
  ): void {
    this.dispatchCommand = dispatchCommand;
    this.resolveInitialConfig = resolveInitialConfig;
  }

  acquire(params: {
    invalidationVersion: number;
    onBinding: (binding: DraftPrewarmBinding | null) => void;
  }): () => void {
    if (this.cleanupTimer !== null) {
      clearTimeout(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    const token = Symbol("draft-prewarm-subscriber");
    this.subscribers.set(token, params);
    this.reconcile();
    this.emitBindingTo(params);

    return () => {
      if (!this.subscribers.delete(token) || this.subscribers.size > 0) {
        return;
      }
      // React StrictMode and with key Synchronization will be first cleanup Again implemented effect. Delayed to the next task confirmation
      // Do you really go away, avoid? create → cleanup delete → create”The Agreement churn.
      this.cleanupTimer = setTimeout(() => {
        this.cleanupTimer = null;
        if (this.subscribers.size > 0) {
          return;
        }
        this.retireCurrent();
        if (!this.current) {
          this.onEmpty();
        }
      }, 0);
    };
  }

  private requestedInvalidationVersion(): number | null {
    let latest: number | null = null;
    for (const subscriber of this.subscribers.values()) {
      latest =
        latest === null
          ? subscriber.invalidationVersion
          : Math.max(latest, subscriber.invalidationVersion);
    }
    return latest;
  }

  private reconcile(): void {
    const requestedVersion = this.requestedInvalidationVersion();
    if (requestedVersion === null) {
      return;
    }
    if (
      this.blockedInvalidationVersion !== null &&
      this.blockedInvalidationVersion !== requestedVersion
    ) {
      this.blockedInvalidationVersion = null;
    }
    if (this.current) {
      if (!this.current.retiring && this.current.invalidationVersion === requestedVersion) {
        return;
      }
      this.retireCurrent();
      // createSession not can be cancelled when issued; onSettled will be ACK The first line delete, Start the latest generation.
      if (this.current) {
        return;
      }
    }
    if (this.blockedInvalidationVersion === requestedVersion) {
      return;
    }
    this.startCurrent(requestedVersion);
  }

  private clearRetryTimer(): void {
    if (this.retryTimer === null) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  /**
   * A createSession receipt that never arrived, or a binding failure (rejected or abnormal) that disposed the
   * client, immediately triggers one deviation-based re-create and at best keeps the existing "return without prewarming" behaviour.
   */
  private scheduleRetryAfterFailure(failed: DraftPrewarmCurrent): void {
    const delay = PREWARM_RETRY_DELAYS_MS[failed.retryAttempt];
    if (delay === undefined) return;
    this.clearRetryTimer();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.current !== failed || failed.retiring || failed.binding !== null) return;
      if (this.subscribers.size === 0) return;
      const requestedVersion = this.requestedInvalidationVersion();
      if (requestedVersion === null || this.blockedInvalidationVersion === requestedVersion) return;
      // Release the failure of the next generation reconcile The single flight.
      this.current = null;
      this.startCurrent(requestedVersion, failed.retryAttempt + 1);
    }, delay);
  }

  private startCurrent(invalidationVersion: number, retryAttempt = 0): void {
    let current!: DraftPrewarmCurrent;
    const controller = startDraftSessionPrewarm({
      workspaceKey: this.workspaceKey,
      dispatchCommand: (type, payload, targetSessionId) =>
        this.dispatchCommand(type, payload, targetSessionId),
      resolveInitialConfig: () => this.resolveInitialConfig?.(),
      onReady: (sessionId) => {
        if (this.current !== current || current.retiring) {
          return;
        }
        let binding!: DraftPrewarmBinding;
        binding = {
          workspaceKey: this.workspaceKey,
          sessionId,
          beginPromotion: () => {
            if (this.current !== current || current.binding !== binding) {
              return false;
            }
            current.controller.markPromotionPending();
            return true;
          },
          promote: () => {
            if (this.current !== current || current.binding !== binding) {
              return;
            }
            current.controller.markPromoted();
          },
          discard: () => {
            if (this.current !== current || current.binding !== binding) {
              return;
            }
            current.controller.markDiscarded();
            current.binding = null;
            this.blockedInvalidationVersion = current.invalidationVersion;
            this.emitBindings();
          },
        };
        current.binding = binding;
        this.emitBindings();
      },
      onSettled: () => {
        current.settled = true;
        if (this.current !== current || !current.retiring) {
          // not being retire But not received binding = createSession Failure; instant recycling can avoid re-examination.
          if (this.current === current && !current.retiring && current.binding === null) {
            this.scheduleRetryAfterFailure(current);
          }
          return;
        }
        this.current = null;
        if (this.subscribers.size > 0) {
          this.reconcile();
        } else {
          this.onEmpty();
        }
      },
    });
    current = {
      invalidationVersion,
      controller,
      binding: null,
      settled: false,
      retiring: false,
      retryAttempt,
    };
    this.current = current;
  }

  private retireCurrent(): void {
    const current = this.current;
    if (!current || current.retiring) {
      return;
    }
    this.clearRetryTimer();
    current.retiring = true;
    current.binding = null;
    current.controller.dispose();
    this.emitBindings();
    if (current.settled) {
      this.current = null;
    }
  }

  private emitBindings(): void {
    for (const subscriber of this.subscribers.values()) {
      this.emitBindingTo(subscriber);
    }
  }

  private emitBindingTo(subscriber: DraftPrewarmSubscriber): void {
    const current = this.current;
    subscriber.onBinding(
      current && !current.retiring && current.invalidationVersion === subscriber.invalidationVersion
        ? current.binding
        : null,
    );
  }
}

const draftPrewarmCoordinatorsByTransport = new Map<
  unknown,
  Map<string, DraftSessionPrewarmCoordinator>
>();

function logicalDraftOwnerKey(workspaceKey: string, paneId: string): string {
  return JSON.stringify([workspaceKey, paneId]);
}

function getDraftSessionPrewarmCoordinator(params: {
  workspaceKey: string;
  paneId: string;
  transportIdentity: unknown;
  dispatchCommand: DispatchCommand;
  resolveInitialConfig: (() => Partial<SessionConfigState> | undefined) | undefined;
}): DraftSessionPrewarmCoordinator {
  let transportCoordinators = draftPrewarmCoordinatorsByTransport.get(params.transportIdentity);
  if (!transportCoordinators) {
    transportCoordinators = new Map();
    draftPrewarmCoordinatorsByTransport.set(params.transportIdentity, transportCoordinators);
  }
  const ownerKey = logicalDraftOwnerKey(params.workspaceKey, params.paneId);
  let coordinator = transportCoordinators.get(ownerKey);
  if (!coordinator) {
    coordinator = new DraftSessionPrewarmCoordinator(
      params.workspaceKey,
      params.dispatchCommand,
      params.resolveInitialConfig,
      () => {
        if (transportCoordinators?.get(ownerKey) !== coordinator) {
          return;
        }
        transportCoordinators.delete(ownerKey);
        if (transportCoordinators.size === 0) {
          draftPrewarmCoordinatorsByTransport.delete(params.transportIdentity);
        }
      },
    );
    transportCoordinators.set(ownerKey, coordinator);
  }
  return coordinator;
}

export function useDraftSessionPrewarm(params: {
  /** pane unbound session sessionId===null)Time to activate. */
  enabled: boolean;
  workspaceKey: string;
  /** the same workspace The logic within pane Identity; synchronization must remain stable. */
  paneId: string;
  /** The external capacity increases when changes; it is only used for recycling and rebuilding unreferred draft pre-heating sessions. */
  invalidationVersion?: number;
  /** conversation provider of transport identity; same workspace lease It remains unchanged when it changes. */
  transportIdentity: unknown;
  dispatchCommand: DispatchCommand;
  /** Preheat session initial config (The overall “last choice”, synchronized analysis; let the project first to be the overall, not flashing. */
  resolveInitialConfig?: () => Partial<SessionConfigState> | undefined;
}): DraftSessionPrewarm {
  const {
    enabled,
    workspaceKey,
    paneId,
    transportIdentity,
    invalidationVersion = 0,
    dispatchCommand,
    resolveInitialConfig,
  } = params;
  // workspace/pane/transport Joint definition of logic owner: same owner Repeated use single-flight, transport
  // Generations are still new coordinator, Ensure the old session The cleaning will not be wrong transport.
  const owner = useMemo(
    () => ({ workspaceKey, paneId, transportIdentity }),
    [paneId, transportIdentity, workspaceKey],
  );
  const coordinator = useMemo(
    () =>
      getDraftSessionPrewarmCoordinator({
        workspaceKey,
        paneId,
        transportIdentity,
        dispatchCommand,
        resolveInitialConfig,
      }),
    [owner],
  );
  useLayoutEffect(() => {
    coordinator.update(dispatchCommand, resolveInitialConfig);
  }, [coordinator, dispatchCommand, resolveInitialConfig]);
  const generation = useMemo(() => ({ owner }), [enabled, invalidationVersion, owner]);
  const [ready, setReady] = useState<{
    generation: typeof generation;
    binding: DraftPrewarmBinding;
  } | null>(null);

  useEffect(() => {
    if (!enabled) return;
    return coordinator.acquire({
      invalidationVersion,
      onBinding: (binding) => {
        setReady((current) => {
          if (!binding) {
            return current?.generation === generation ? null : current;
          }
          return { generation, binding };
        });
      },
    });
  }, [coordinator, enabled, generation, invalidationVersion]);

  return { binding: ready?.generation === generation ? ready.binding : null };
}
