import { useCallback, useEffect, useMemo, useState, type RefObject } from "react";
import type {
  ConversationRowTarget,
  ConversationSnapshot,
} from "@orvlet/shared/orvlet-protocol-v4";
import { toast } from "@/components/ui/toast.js";
import {
  composerEditSessionKey,
  readQueueItemEditLock,
  type ComposerEditDraftConfig,
  type ComposerEditInvalidReason,
  type ComposerEditSession,
  type QueueItemEditLock,
  type QueueItemWithEditLock,
} from "./contract.js";
import { ensureEditorIdentity, useEditorIdentity } from "./editorIdentity.js";
import {
  QueueEditLockCoordinator,
  type QueueEditLockCommandDispatcher,
} from "./editLockMachine.js";
import {
  createComposerEditScopeId,
  getComposerEditSession,
  useComposerEditStore,
} from "./store.js";

export interface UseComposerEditModeParams {
  sessionId: string | null;
  workspaceKey: string;
  snapshot: ConversationSnapshot | null;
  snapshotRef: RefObject<ConversationSnapshot | null>;
  editLocks?: Readonly<Record<string, QueueItemEditLock | undefined>>;
  readCurrentDraftConfig: () => ComposerEditDraftConfig;
  dispatchCommand: QueueEditLockCommandDispatcher;
}

export interface ComposerEditModeHandle {
  editSession: ComposerEditSession | undefined;
  activeScopeId: string | null;
  invalidReason: ComposerEditInvalidReason | null;
  editorId: string;
  pendingLockQueueItemId: string | null;
  beginUserQueryEdit: (target: ConversationRowTarget) => Promise<boolean>;
  beginQueueItemEdit: (queueItemId: string) => Promise<boolean>;
  cancelEdit: () => void;
  finishEdit: () => void;
  releaseQueueItemEditLock: (queueItemId: string) => void;
  requestEditFocus: () => void;
}

function submittedEditConfig(
  submitted: ComposerEditDraftConfig,
  fallback: ComposerEditDraftConfig,
): ComposerEditDraftConfig {
  return {
    // Never auto-seed Full access from an older row if not explicitly active.
    mode: submitted.mode ?? fallback.mode,
    planEnabled: submitted.planEnabled ?? fallback.planEnabled,
    modelSelection: submitted.modelSelection ?? fallback.modelSelection,
  };
}

export function useComposerEditMode({
  sessionId,
  workspaceKey,
  snapshot,
  snapshotRef,
  editLocks,
  readCurrentDraftConfig,
  dispatchCommand,
}: UseComposerEditModeParams): ComposerEditModeHandle {
  const { editorId, confirmed: editorIdentityConfirmed } = useEditorIdentity();
  const sessionKey = sessionId ? composerEditSessionKey(workspaceKey, sessionId) : null;
  const editSession = useComposerEditStore((state) =>
    sessionKey ? state.sessions[sessionKey] : undefined,
  );
  const [pendingLockQueueItemId, setPendingLockQueueItemId] = useState<string | null>(null);
  // A pane can re-render with a new dispatch callback during an outstanding lock.
  // Keep the binding alive across those renders and retain its own route for cleanup.
  const binding = useMemo(() => {
    const route = { dispatchCommand, active: true, pending: false, scope: "" };
    const coordinator = new QueueEditLockCoordinator((...args) => route.dispatchCommand(...args));
    return { route, coordinator };
  }, [sessionKey]);
  const { route, coordinator } = binding;
  route.dispatchCommand = dispatchCommand;
  useEffect(() => {
    route.active = true;
    setPendingLockQueueItemId(null);
    return () => {
      route.active = false;
      if (sessionKey && getComposerEditSession(sessionKey)?.scopeId === route.scope) {
        useComposerEditStore.getState().end(sessionKey);
      }
      if (sessionId) void coordinator.releaseAll(sessionId);
    };
  }, [coordinator, route, sessionId, sessionKey]);

  const invalidReason = useMemo<ComposerEditInvalidReason | null>(() => {
    if (!editSession || !snapshot || snapshot.sessionId !== sessionId) return null;
    if (editSession.target.kind === "userQuery") {
      const targetRowId = editSession.target.rowId;
      const row = snapshot.rows.window.find((candidate) => candidate.rowId === targetRowId);
      return row && row.kind === "userInput" && row.actions?.canEdit ? null : "notLatest";
    }
    const targetQueueId = editSession.target.queueItemId;
    const item = snapshot.queue.items.find((candidate) => candidate.queueItemId === targetQueueId);
    if (!item) return "queueItemRemoved";
    const lock = readQueueItemEditLock(item, editLocks);
    if (editSession.lockConfirmed && (lock?.editorId !== editorId || lock.leaseId !== editSession.leaseId || item.text !== editSession.loadedText)) {
      return "editLockLost";
    }
    return null;
  }, [editLocks, editSession, editorId, sessionId, snapshot]);

  // Confirm lock ownership once projection reflects our editorId.
  useEffect(() => {
    if (!editSession || editSession.lockConfirmed || !sessionKey || !snapshot) return;
    if (editSession.target.kind !== "queueItem") return;
    const targetQueueId = editSession.target.queueItemId;
    const item = snapshot.queue.items.find((candidate) => candidate.queueItemId === targetQueueId);
    if (!item) return;
    const lock = readQueueItemEditLock(item, editLocks);
    if (lock?.editorId === editorId && lock.leaseId === editSession.leaseId) {
      useComposerEditStore.getState().update(sessionKey, { lockConfirmed: true });
    }
  }, [editLocks, editSession, editorId, sessionKey, snapshot]);

  // Heal orphaned locks owned by this editorId after reload.
  useEffect(() => {
    if (!editorIdentityConfirmed || !sessionId || !snapshot || snapshot.sessionId !== sessionId) {
      return;
    }
    const itemsWithLocks: QueueItemWithEditLock[] = snapshot.queue.items.map((item) => {
      const lock = readQueueItemEditLock(item, editLocks);
      return lock ? { ...item, editLock: lock } : item;
    });
    const activeEditQueueItemId =
      editSession?.target.kind === "queueItem" ? editSession.target.queueItemId : null;
    void coordinator.healOrphanLocks({
      sessionId,
      editorId,
      items: itemsWithLocks,
      activeEditQueueItemId,
    });
  }, [coordinator, editLocks, editSession, editorId, editorIdentityConfirmed, sessionId, snapshot]);

  const beginUserQueryEdit = useCallback(
    async (target: ConversationRowTarget): Promise<boolean> => {
      if (!sessionId || !sessionKey || route.pending || getComposerEditSession(sessionKey)) return false;
      const row = snapshotRef.current?.rows.window.find((candidate) => candidate.rowId === target.rowId);
      if (!row || row.kind !== "userInput" || !row.actions?.canEdit || !row.entityId) {
        return false;
      }
      const scopeId = createComposerEditScopeId(sessionId);
      route.scope = scopeId;
      const rowConfig = row as Partial<ComposerEditDraftConfig>;
      const config = submittedEditConfig(
        {
          mode: rowConfig.mode,
          planEnabled: rowConfig.planEnabled,
          modelSelection: rowConfig.modelSelection,
        },
        readCurrentDraftConfig(),
      );
      useComposerEditStore.getState().begin(
        sessionKey,
        {
          target: { kind: "userQuery", rowId: row.rowId, entityId: row.entityId },
          scopeId,
          inputKind: "sendText",
          loadedText: row.text,
          lockConfirmed: false,
        },
        {
          text: row.text,
          attachments: row.attachments ?? [],
          config,
        },
      );
      return true;
    },
    [readCurrentDraftConfig, route, sessionId, sessionKey, snapshotRef],
  );

  const beginQueueItemEdit = useCallback(
    async (queueItemId: string): Promise<boolean> => {
      if (!sessionId || !sessionKey || route.pending || !route.active ||
          getComposerEditSession(sessionKey) || snapshotRef.current?.sessionId !== sessionId) return false;
      const item = snapshotRef.current?.queue.items.find(
        (candidate) => candidate.queueItemId === queueItemId,
      );
      if (!item || item.kind === "compact" || item.dispatch.state !== "queued" || item.delivery.admitted !== "queue") return false;

      route.pending = true;
      setPendingLockQueueItemId(queueItemId);
      try {
        const confirmedEditorId = await ensureEditorIdentity();
        if (!route.active) return false;
        const lockResult = await coordinator.acquire({
          sessionId,
          queueItemId,
          editorId: confirmedEditorId,
        });
        if (!lockResult.ok) {
          toast(
            lockResult.reason === "reserved"
              ? "This queued message is already starting and can no longer be edited."
              : lockResult.reason === "locked"
                ? "This queued message is currently being edited in another window."
                : "Could not lock this queued message for editing.",
          );
          return false;
        }
        const latest = snapshotRef.current?.queue.items.find(
          (candidate) => candidate.queueItemId === queueItemId,
        );
        if (!route.active || snapshotRef.current?.sessionId !== sessionId ||
            !latest || latest.text !== item.text || getComposerEditSession(sessionKey)) {
          void coordinator.release(sessionId, queueItemId);
          return false;
        }
        const scopeId = createComposerEditScopeId(sessionId);
        route.scope = scopeId;
        const text = latest.text;
        const latestLock = readQueueItemEditLock(latest, editLocks);
        useComposerEditStore.getState().begin(
          sessionKey,
          {
            target: { kind: "queueItem", queueItemId },
            scopeId,
            inputKind: latest.kind === "sendGoalCommand" ? "sendGoalCommand" : "sendText",
            loadedText: text,
            leaseId: lockResult.leaseId,
            leaseProof: lockResult.leaseProof,
            lockConfirmed: latestLock?.editorId === confirmedEditorId && latestLock.leaseId === lockResult.leaseId,
          },
          {
            text,
            attachments: latest.attachments ?? [],
            config: submittedEditConfig(
              {
                mode: latest.mode,
                planEnabled: latest.planEnabled,
                modelSelection: latest.modelSelection,
              },
              readCurrentDraftConfig(),
            ),
          },
        );
        return true;
      } finally {
        route.pending = false;
        if (route.active) setPendingLockQueueItemId(null);
      }
    },
    [
      coordinator,
      editLocks,
      readCurrentDraftConfig,
      route,
      sessionId,
      sessionKey,
      snapshotRef,
    ],
  );

  const endEdit = useCallback(
    (releaseLock: boolean) => {
      if (!sessionKey) return;
      const current = getComposerEditSession(sessionKey);
      if (!current || current.scopeId !== route.scope || !route.active) return;
      if (sessionId && current.target.kind === "queueItem") {
        if (releaseLock) {
          void coordinator.release(sessionId, current.target.queueItemId);
        } else {
          coordinator.markReleasedByCommit(sessionId, current.target.queueItemId);
        }
      }
      useComposerEditStore.getState().end(sessionKey);
    },
    [coordinator, route, sessionId, sessionKey],
  );

  const cancelEdit = useCallback(() => endEdit(true), [endEdit]);
  const finishEdit = useCallback(() => endEdit(false), [endEdit]);

  const releaseQueueItemEditLock = useCallback(
    (queueItemId: string) => {
      if (!sessionId) return;
      void coordinator.release(sessionId, queueItemId);
    },
    [coordinator, sessionId],
  );

  const requestEditFocus = useCallback(() => {
    if (sessionKey) useComposerEditStore.getState().requestFocus(sessionKey);
  }, [sessionKey]);

  return {
    editSession,
    activeScopeId: editSession?.scopeId ?? sessionId,
    invalidReason,
    editorId,
    pendingLockQueueItemId,
    beginUserQueryEdit,
    beginQueueItemEdit,
    cancelEdit,
    finishEdit,
    releaseQueueItemEditLock,
    requestEditFocus,
  };
}
