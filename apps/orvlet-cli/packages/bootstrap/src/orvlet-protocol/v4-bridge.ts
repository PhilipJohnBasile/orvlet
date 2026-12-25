import { randomUUID as worktreeRequestId } from "node:crypto";
import { worktreeReadinessResponseSchema, orvletProtocolMethods as worktreeProtocolMethods } from "@orvlet/shared";
import { V4WorkspaceSetupNotReadyError } from "../orvlet-protocol-v4/commands/prompt-turn.js";
import { resolveTemporarySessionStorageRoot } from "./temporary-sessions.js";
import { createSessionPhaseRecorder } from "./stored-session-phase.js";
import { V4CommandExecutor } from "../orvlet-protocol-v4/commands/executor.js";
import { V4QueuePromotionLeaseUnavailableError } from "../orvlet-protocol-v4/commands/handlers/queue.js";
import type { V4CommandCoreHost, V4SessionRecordView } from "../orvlet-protocol-v4/commands/types.js";
import { PersistentCommandIndex } from "../orvlet-protocol-v4/persistent-command-index.js";
import { shouldAutoDrainV4QueueHead } from "../orvlet-protocol-v4/queue-auto-drain.js";
import { loadPersistentCommandFacts } from "../orvlet-protocol-v4/persistent-command-facts.js";
import { ConversationV4Gateway } from "../orvlet-protocol-v4/v4-gateway.js";
import type { GoalStatus, SessionId } from "@orvlet/contracts";
import {
  type OrvletProtocolAgentServerContext,
  type OrvletProtocolSessionRecord,
  createProtocolLogger,
} from "./server-types.js";
import { createStoredSessionSummariesReader } from "./v4-bridge-stored-summaries.js";
import type { V4CoreBridgeReferences, V4GatewayBridgeReferences } from "./v4-bridge-reference-contracts.js";
import { createV4CoreBaseMethods } from "./v4-bridge-core-base.js";
import { createV4CoreInputMethods } from "./v4-bridge-core-input.js";
import { createV4CoreInputSettlementMethods } from "./v4-bridge-core-input-settlement.js";
import { createV4CoreCommandFactMethods } from "./v4-bridge-core-command-facts.js";
import { createV4CoreRowActionMethods } from "./v4-bridge-core-row-actions.js";
import { createV4CoreLifecycleMethods } from "./v4-bridge-core-lifecycle.js";
import { createV4CoreForkMethods } from "./v4-bridge-core-forks.js";
import { createV4GatewayLifecycleHooks } from "./v4-bridge-gateway-lifecycle.js";
import { createV4GatewaySeedHooks } from "./v4-bridge-gateway-seeds.js";
import { createV4GatewayIndexHooks } from "./v4-bridge-gateway-index.js";
import { createV4GatewayCommandHooks } from "./v4-bridge-gateway-commands.js";
import { createV4GatewayAttachmentHooks } from "./v4-bridge-gateway-attachments.js";
import { createV4GatewayWorkflowReadHooks } from "./v4-bridge-gateway-workflow-reads.js";
import { createV4GatewayHydrationHooks } from "./v4-bridge-gateway-hydration.js";
import { createV4GatewayLoggingHooks } from "./v4-bridge-gateway-logging.js";
import { createIdleCacheCompactionScheduler } from "./idle-cache-compaction.js";

export function createConversationV4Gateway(
  context: OrvletProtocolAgentServerContext,
): ConversationV4Gateway {
  const log = createProtocolLogger(context.deps)?.child({
    module: "bootstrap.orvlet_protocol_v4_gateway",
  });
  const persistentCommands = new PersistentCommandIndex({
    loadSession: async (sessionId) => {
      const live = context.sessions.get(sessionId);
      const stored = await context.deps.sessionStore?.getSession(sessionId as SessionId);
      if (!live && !stored) return null;
      const workspacePath = live?.workspace.workspacePath ?? stored?.directory;
      if (!workspacePath) return null;
      const workspaceIdentity = live?.workspace.workspaceIdentity ?? stored?.workspaceID;
      const facts = context.deps.sessionStore
        ? await loadPersistentCommandFacts(context.deps.sessionStore, sessionId as SessionId, {
            discardAdmittedOnLoad: !live,
          })
        : undefined;
      return {
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity: String(workspaceIdentity) } : {}),
        ...(facts ? { facts } : {}),
      };
    },
  });
  let nativeExecutor: V4CommandExecutor;
  const autoDrainRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const setupWatches = new Set<OrvletProtocolSessionRecord>();
  const getWorkspaceSetupReadiness: NonNullable<V4CommandCoreHost["getWorkspaceSetupReadiness"]> = async (record, wait) => {
    // Only the owning Host explicitly enables this stdio capability. Standalone CLI is unchanged.
    if ((context.deps.env ?? process.env).ORVLET_HOST_WORKTREE_READINESS !== "1" || record.workspace.workspaceIdentity?.trim()) return null;
    const result = await context.requestClient(worktreeProtocolMethods.interactionWorktreeReadiness, {
      requestId: `${record.app.sessionId}:readiness:${worktreeRequestId()}`,
      sessionId: record.app.sessionId,
      workspace: record.workspace,
      ...(wait ? { wait: true } : {}),
    }, worktreeReadinessResponseSchema, { timeoutMs: wait ? 35_000 : 10_000 });
    if (context.sessions.get(record.app.sessionId) !== record) throw new Error("The worktree task owner changed.");
    return result.readiness;
  };
  const watchWorkspaceSetup = (view: V4SessionRecordView): void => {
    const record = view as OrvletProtocolSessionRecord;
    if (setupWatches.has(record)) return;
    setupWatches.add(record);
    void (async () => {
      for (;;) {
        if (context.sessions.get(record.app.sessionId) !== record) return;
        const setup = await getWorkspaceSetupReadiness(record, true);
        if (!setup || setup.phase === "ready") {
          // Existing auto-drain respects the user's pause, edit/remove and the current queue head.
          await autoDrainV4QueueIfReady(record);
          return;
        }
        if (setup.phase !== "setup" || !setup.runId) return; // Failure/restart requires explicit user retry.
      }
    })().catch(() => context.logger?.warn("Worktree setup watch stopped; submitted input remains held", { sessionId: record.app.sessionId })).finally(() => setupWatches.delete(record));
  };
  // Idle compaction before the prompt cache expires (specs/prompt-cache-idle.md): an ordinary
  // `compact` command through this executor, scheduled when a task becomes idle.
  const idleCacheCompaction = createIdleCacheCompactionScheduler({
    context,
    execute: (envelope) => nativeExecutor.execute(envelope),
    queueLength: (sessionId) => (context.v4Gateway?.getQueueHead(sessionId) ? 1 : 0),
  });
  context.idleCacheCompaction = idleCacheCompaction;
  const autoDrainInFlight = new Set<string>();
  const autoDrainV4QueueIfReady = async (record: OrvletProtocolSessionRecord): Promise<void> => {
    const sessionId = record.app.sessionId;
    if (autoDrainInFlight.has(sessionId)) {
      scheduleAutoDrainRetry(record);
      return;
    }
    autoDrainInFlight.add(sessionId);
    try {
      const head = context.v4Gateway?.getQueueHead(record.app.sessionId);
      if (!head) {
        // The external recovery FIFO consumed to the empty; guide It is only by core tool-batch Consumption within the border.
        record.app.completeExternalQueueDrain();
        if (!record.activeAbortController && record.app.runtime.getActiveForegroundExecutionId() === undefined) {
          idleCacheCompaction.noteIdle(record);
        }
        return;
      }
      const coreForegroundBusy = record.app.runtime.getActiveForegroundExecutionId() !== undefined;
      if (
        head.autoDrain &&
        head.dispatchState === "queued" &&
        (record.activeAbortController !== undefined || coreForegroundBusy)
      ) {
        // Auto-drain retry schedules when busy lock is released.
        scheduleAutoDrainRetry(record);
        return;
      }
      let targetStatus: GoalStatus | null = null;
      if (head.autoDrain && head.dispatchState === "queued" && !record.activeAbortController) {
        try {
          targetStatus = (await record.app.readTarget())?.status ?? null;
        } catch (error) {
          // Held state prevents premature goal verification while target is unconfirmed.
          context.logger?.warn("v4 auto-drain held because target state could not be read", {
            error: error instanceof Error ? error.message : String(error),
            queueItemId: head.queueItemId,
            sessionId: record.app.sessionId,
          });
          return;
        }
      }
      if (
        !shouldAutoDrainV4QueueHead({
          autoDrain: head.autoDrain,
          dispatchState: head.dispatchState,
          sessionBusy: Boolean(record.activeAbortController) || coreForegroundBusy,
          targetStatus,
        })
      ) {
        return;
      }
      // After the suspension of the bar recovery, the old item exists only in the projection and not the new activeTurn Memory; the ordinary text must also be
      // and typed /goal, /compact Just go to the full projected team head, avoiding new entries beyond the old suspension points.
      try {
        await nativeExecutor.execute(
          {
            baseRevision: 0,
            clientId: "v4-auto-drain",
            commandId: `auto-${head.kind}-${Date.now()}-${head.queueItemId}`,
            issuedAt: Date.now(),
            payload: { queueItemId: head.queueItemId },
            sessionId: record.app.sessionId,
            type: "sendQueuedNow",
          },
          undefined,
          { autoDrainPromotion: true },
        );
      } catch (error) {
        if (error instanceof V4WorkspaceSetupNotReadyError) {
          watchWorkspaceSetup(record);
          return;
        }
        if (error instanceof V4QueuePromotionLeaseUnavailableError) {
          // precheck and handler Possibly new entries notification; idle-only The final atomic judgment.
          scheduleAutoDrainRetry(record);
          return;
        }
        // Automatic Increasing Failure cannot continue to exceed that FIFO barrier; Reset and retain the original item and re-test the user.
        await record.app.setQueueAutoDrain(false);
        context.logger?.warn("v4 auto-drain failed and queue was paused", {
          error: error instanceof Error ? error.message : String(error),
          queueItemId: head.queueItemId,
          sessionId: record.app.sessionId,
        });
      }
    } finally {
      autoDrainInFlight.delete(sessionId);
    }
  };
  const scheduleAutoDrainRetry = (record: OrvletProtocolSessionRecord): void => {
    const sessionId = record.app.sessionId;
    if (autoDrainRetryTimers.has(sessionId)) return;
    const timer = setTimeout(() => {
      autoDrainRetryTimers.delete(sessionId);
      if (context.sessions.get(sessionId) !== record) return;
      void autoDrainV4QueueIfReady(record).catch((error: unknown) => {
        context.logger?.warn("v4 auto-drain idle reevaluation failed", {
          error: error instanceof Error ? error.message : String(error),
          sessionId,
        });
      });
    }, 100);
    timer.unref?.();
    autoDrainRetryTimers.set(sessionId, timer);
  };
  const coreReferences: V4CoreBridgeReferences = {
    context,
    persistentCommands,
    getCoreHost: () => coreHost,
    getWorkspaceSetupReadiness,
    watchWorkspaceSetup,
    autoDrainV4QueueIfReady,
  };
  const coreHost: V4CommandCoreHost = {
    ...createV4CoreBaseMethods(coreReferences),
    ...createV4CoreInputMethods(coreReferences),
    ...createV4CoreInputSettlementMethods(coreReferences),
    ...createV4CoreCommandFactMethods(coreReferences),
    ...createV4CoreRowActionMethods(coreReferences),
    ...createV4CoreLifecycleMethods(coreReferences),
    ...createV4CoreForkMethods(coreReferences),
  };
  nativeExecutor = new V4CommandExecutor(coreHost);
  const sessionPhaseRecorder = createSessionPhaseRecorder(
    resolveTemporarySessionStorageRoot(context.deps.env),
    (error) =>
      context.logger?.warn("session phase could not be persisted", {
        error: error instanceof Error ? error.message : String(error),
        event: "orvlet_protocol.v4.session_phase_persist_failed",
        module: "bootstrap.orvlet_protocol",
      }),
  );
  const loadStoredSessionSummaries = createStoredSessionSummariesReader(context);
  const gatewayReferences: V4GatewayBridgeReferences = {
    ...coreReferences,
    log,
    sessionPhaseRecorder,
    loadStoredSessionSummaries,
    getNativeExecutor: () => nativeExecutor,
  };
  return new ConversationV4Gateway({
    ...createV4GatewayLifecycleHooks(gatewayReferences),
    ...createV4GatewaySeedHooks(gatewayReferences),
    ...createV4GatewayIndexHooks(gatewayReferences),
    ...createV4GatewayCommandHooks(gatewayReferences),
    ...createV4GatewayAttachmentHooks(gatewayReferences),
    ...createV4GatewayWorkflowReadHooks(gatewayReferences),
    ...createV4GatewayHydrationHooks(gatewayReferences),
    ...createV4GatewayLoggingHooks(gatewayReferences),
  });
}
