// Answers Approve Once / Deny / Reply chosen in a native notification
// (specs/native-desktop-edges.md, "Actionable notifications"). Each action takes the task's
// conversation lease through its own workspace connection (the Agent Manager path), re-validates
// against the live snapshot, sends the same command the Agent Manager sends and reports the
// outcome to Main, which opens the task for `open` or when nothing is reported.
import { useCallback, useEffect, useRef, useState } from "react";
import {
  taskNotificationActionSchema,
  type IPlatformService,
  type TaskNotificationAction,
} from "@orvlet/shared";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { decideNotificationAction } from "@/lib/notificationActions.js";
import { findTaskWorkspaceTarget, type TaskWorkspaceTarget } from "@/lib/taskWorkspaceTarget.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { pendingCommandRegistry } from "@/v4/pendingCommandRegistry.js";
import { useV4Conversation, V4PaneConversationProvider } from "@/v4/V4ConversationContext.js";

const SNAPSHOT_TIMEOUT_MS = 15_000;
const HOST_FALLBACK_BUFFER_MS = 250;

interface PendingNotificationAction {
  action: TaskNotificationAction;
  target: TaskWorkspaceTarget;
}

/**
 * Narrow mount gate for actionable notifications: mounts on Electron (`isDesktop`) and on the
 * native macOS shell (`isMacDesktop`) only when `platform.onTaskNotificationAction` is available,
 * without setting `isDesktop = true` or mounting Electron-only hosts in `OrvletMac`.
 */
export function shouldMountNotificationActionHost(input: {
  isDesktop?: boolean;
  isMacDesktop?: boolean;
  platform: Pick<IPlatformService, "onTaskNotificationAction"> | null | undefined;
}): boolean {
  return Boolean((input.isDesktop || input.isMacDesktop) && input.platform?.onTaskNotificationAction);
}

function NotificationActionWorker({
  action,
  snapshotTimeoutMs,
  onDone,
}: {
  action: TaskNotificationAction;
  snapshotTimeoutMs: number;
  onDone: (outcome: "done" | "open" | "stale") => void;
}) {
  const { layer, sendCommand } = useV4Conversation();
  const settledRef = useRef(false);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  useEffect(() => {
    let disposed = false;
    const lease = layer.acquire(action.taskId);
    let unsubscribe: (() => void) | null = null;
    const finish = (outcome: "done" | "open" | "stale") => {
      if (disposed || settledRef.current) return;
      settledRef.current = true;
      onDoneRef.current(outcome);
    };
    const timer = setTimeout(() => {
      logger.warn("[notification-action] the task's snapshot did not arrive; opening the task", {
        taskId: action.taskId,
      });
      finish("open");
    }, snapshotTimeoutMs);

    const handleSnapshot = () => {
      const snapshot = lease.store.getState().snapshot;
      if (disposed || settledRef.current || !snapshot || snapshot.sessionId !== action.taskId) return;
      clearTimeout(timer);
      unsubscribe?.();
      unsubscribe = null;
      const decision = decideNotificationAction(action, snapshot);
      if (decision.kind === "open" || decision.kind === "stale") {
        finish(decision.kind);
        return;
      }
      const envelope =
        decision.kind === "sendText"
          ? createCommandEnvelope({
              type: "sendText",
              sessionId: action.taskId,
              payload: { text: decision.text },
            })
          : createCommandEnvelope({
              type: "resolveInteraction",
              sessionId: action.taskId,
              payload: { interactionId: decision.interactionId, answer: decision.answer },
            });
      pendingCommandRegistry.record(envelope);
      void sendCommand(envelope)
        .then((ack) => {
          pendingCommandRegistry.applyAck(envelope, ack);
          const accepted =
            ack.status === "accepted" || ack.status === "duplicate" || ack.status === "noop";
          if (!accepted) {
            logger.warn("[notification-action] command rejected", {
              type: envelope.type,
              status: ack.status,
              reasonCode: ack.reasonCode,
            });
          }
          finish(accepted ? "done" : "open");
        })
        .catch((error: unknown) => {
          logger.warn("[notification-action] command failed", { type: envelope.type, error });
          finish("open");
        });
    };
    unsubscribe = lease.store.subscribe(handleSnapshot);
    handleSnapshot();
    return () => {
      disposed = true;
      clearTimeout(timer);
      unsubscribe?.();
      lease.release();
    };
  }, [action, layer, sendCommand, snapshotTimeoutMs]);

  return null;
}

/** Mounted once per window; renders nothing visible. */
export function NotificationActionHost({
  snapshotTimeoutMs = SNAPSHOT_TIMEOUT_MS,
}: {
  snapshotTimeoutMs?: number;
} = {}) {
  const platform = useOptionalPlatform();
  const [pending, setPending] = useState<PendingNotificationAction[]>([]);
  const platformRef = useRef(platform);
  platformRef.current = platform;
  const pendingActionIdsRef = useRef(new Set<string>());
  const fallbackTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  const settleAction = useCallback((actionId: string, outcome: "done" | "open" | "stale") => {
    if (!pendingActionIdsRef.current.has(actionId)) return;
    pendingActionIdsRef.current.delete(actionId);
    const timer = fallbackTimersRef.current.get(actionId);
    if (timer !== undefined) {
      clearTimeout(timer);
      fallbackTimersRef.current.delete(actionId);
    }
    platformRef.current?.reportTaskNotificationActionResult?.({ actionId, outcome });
    setPending((current) => current.filter((item) => item.action.actionId !== actionId));
  }, []);

  useEffect(() => {
    const timers = fallbackTimersRef.current;
    const ids = pendingActionIdsRef.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      ids.clear();
    };
  }, []);

  useEffect(() => {
    if (!platform?.onTaskNotificationAction) return;
    return platform.onTaskNotificationAction((rawAction) => {
      const parsed = taskNotificationActionSchema.safeParse(rawAction);
      if (!parsed.success) {
        logger.warn("[notification-action] ignored invalid notification action payload");
        return;
      }
      const action = parsed.data;
      if (pendingActionIdsRef.current.has(action.actionId)) return;
      const target = findTaskWorkspaceTarget(action.taskId);
      if (!target) {
        logger.warn("[notification-action] task not found in this window; opening it", {
          taskId: action.taskId,
        });
        platform.reportTaskNotificationActionResult?.({ actionId: action.actionId, outcome: "open" });
        return;
      }
      pendingActionIdsRef.current.add(action.actionId);
      const fallbackTimer = setTimeout(() => {
        logger.warn("[notification-action] workspace was not ready; opening the task", {
          taskId: action.taskId,
        });
        settleAction(action.actionId, "open");
      }, snapshotTimeoutMs + HOST_FALLBACK_BUFFER_MS);
      fallbackTimersRef.current.set(action.actionId, fallbackTimer);
      setPending((current) => [...current, { action, target }]);
    });
  }, [platform, settleAction, snapshotTimeoutMs]);

  return (
    <>
      {pending.map(({ action, target }) => (
        <V4PaneConversationProvider key={action.actionId} scope={target}>
          <NotificationActionWorker
            action={action}
            snapshotTimeoutMs={snapshotTimeoutMs}
            onDone={(outcome) => settleAction(action.actionId, outcome)}
          />
        </V4PaneConversationProvider>
      ))}
    </>
  );
}
