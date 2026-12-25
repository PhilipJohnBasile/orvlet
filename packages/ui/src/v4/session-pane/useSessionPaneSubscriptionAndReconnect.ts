// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Lease subscription lifecycle, focus-ranked coalescing, online model
// transitions, incomplete-turn autoload, route restore, auto-reconnect, and
// pending-command recovery for SessionPane (row 3494).

import {
  useEffect,
  useLayoutEffect,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { OrvletProvider } from "@orvlet/shared";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import type { useServices } from "@/hooks/useServices.js";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { shouldAutoLoadIncompleteLeadingTurn } from "@/v4/conversationProjectionStore.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import { useAutoReconnect } from "@/v4/useAutoReconnect.js";
import type { useConversationProjection } from "@/v4/useConversationProjection.js";
import { usePendingCommandRecovery } from "@/v4/usePendingCommandRecovery.js";
import { useRouteRestore } from "@/v4/useRouteRestore.js";
import type { useV4Conversation } from "@/v4/V4ConversationContext.js";
import { resolveConnectionStatusProjections } from "../connectionStatusProjections.js";
import { resolveErrored } from "../errored.js";
import { resolveRecoverableCommand } from "../recoverableCommand.js";
import { resolveSubscriptionDown } from "../subscriptionDown.js";
import { useSessionPaneHandleDismissPendingRecovery } from "../useSessionPaneHandleDismissPendingRecovery.js";
import { useSessionPaneHandleLoadAllOlder } from "../useSessionPaneHandleLoadAllOlder.js";
import { useSessionPaneHandleManualReconnect } from "../useSessionPaneHandleManualReconnect.js";
import { useSessionPaneHandleOnlineModelTransition } from "../useSessionPaneHandleOnlineModelTransition.js";
import { useSessionPaneHandleResendPendingCommand } from "../useSessionPaneHandleResendPendingCommand.js";
import { useSessionPaneLeaseLoaders } from "../useSessionPaneLeaseLoaders.js";
import { useSessionPaneShowModelChangeNotice } from "../useSessionPaneShowModelChangeNotice.js";
import type { SessionPaneQueueEditOperation } from "./useSessionPaneQueueAndTurnActions.js";
import type {
  SessionPaneDispatchCommand,
  SessionPaneDraftCreatedHandler,
  SessionPaneModelSelectionView,
  SessionPanePrewarmBindingLike,
} from "./types.js";

type ServicesShape = ReturnType<typeof useServices>;
type V4ConversationShape = ReturnType<typeof useV4Conversation>;
type ProjectionState = ReturnType<typeof useConversationProjection>;

export interface SessionPaneSubscriptionAndReconnectInput {
  sessionId: string | null;
  effectiveSessionId: string | null;
  workspacePath: string;
  workspaceIdentity: string | undefined;
  remoteSessionId: string | null | undefined;
  workspaceKey: string;
  provider: OrvletProvider | undefined;
  focused: boolean;
  selectionSideChat: boolean;
  layer: V4ConversationShape["layer"];
  lease: SessionLease | null;
  setLease: Dispatch<SetStateAction<SessionLease | null>>;
  state: ProjectionState;
  snapshot: ConversationSnapshot | null;
  terminalHandoffHeld: boolean;
  terminalHandoffHeldRef: RefObject<boolean>;
  prewarmBinding: SessionPanePrewarmBindingLike | null;
  queueEditOperation: SessionPaneQueueEditOperation | null;
  modelSelectionView: SessionPaneModelSelectionView;
  intl: IntlInstance;
  orvletAgentService: ServicesShape["orvletAgentService"];
  onSelectionSideChatUnavailable: (() => void) | undefined;
  dispatchCommand: SessionPaneDispatchCommand;
  handleDraftSessionCreated: SessionPaneDraftCreatedHandler;
}

export function useSessionPaneSubscriptionAndReconnect({
  sessionId,
  effectiveSessionId,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  workspaceKey,
  provider,
  focused,
  selectionSideChat,
  layer,
  lease,
  setLease,
  state,
  snapshot,
  terminalHandoffHeld,
  terminalHandoffHeldRef,
  prewarmBinding,
  queueEditOperation,
  modelSelectionView,
  intl,
  orvletAgentService,
  onSelectionSideChatUnavailable,
  dispatchCommand,
  handleDraftSessionCreated,
}: SessionPaneSubscriptionAndReconnectInput) {
  const autoLoadIncompleteTurnCursorRef = useRef<string | null>(null);

  const { showModelChangeNotice } = useSessionPaneShowModelChangeNotice({
    intl,
    modelSelectionView,
    sessionId,
  });
  const { handleOnlineModelTransition } = useSessionPaneHandleOnlineModelTransition({
    effectiveSessionId,
    focused,
    provider,
    sessionId,
    showModelChangeNotice,
    workspaceIdentity,
    workspaceKey,
    workspacePath,
  });
  const onlineModelTransitionHandlerRef = useRef(handleOnlineModelTransition);
  useLayoutEffect(() => {
    onlineModelTransitionHandlerRef.current = handleOnlineModelTransition;
  }, [handleOnlineModelTransition]);

  const recoverableCommands = usePendingCommandRecovery({
    layer,
    sessionId: effectiveSessionId,
    snapshot,
    status: state.status,
    subscriptionId: state.subscriptionId,
    workspacePath,
    workspaceIdentity,
  });

  useEffect(() => {
    if (!effectiveSessionId) {
      setLease(null);
      return;
    }
    if (terminalHandoffHeld) {
      layer.evictIdle(effectiveSessionId);
      setLease(null);
      return;
    }
    layer.evictIdle(effectiveSessionId);
    const nextLease = layer.acquire(effectiveSessionId);
    const offOnlineModelTransition = nextLease.store.onOnlineModelTransition((transition) => {
      onlineModelTransitionHandlerRef.current(effectiveSessionId, nextLease.store, transition);
    });
    setLease(nextLease);
    return () => {
      offOnlineModelTransition();
      nextLease.release();
      if (terminalHandoffHeldRef.current) layer.evictIdle(effectiveSessionId);
    };
  }, [layer, effectiveSessionId, setLease, terminalHandoffHeld, terminalHandoffHeldRef]);

  // Focus-ranked snapshot coalescing (specs/runtime-and-ui-performance.md §2).
  useEffect(() => {
    if (!effectiveSessionId || !lease) return;
    layer.setSessionFocusRank(effectiveSessionId, focused ? "focused" : "visible-unfocused");
  }, [effectiveSessionId, focused, layer, lease]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const syncVisibility = () => {
      layer.setWindowVisible(document.visibilityState !== "hidden");
    };
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    return () => document.removeEventListener("visibilitychange", syncVisibility);
  }, [layer]);

  useEffect(() => {
    if (!sessionId || !lease || snapshot?.sessionId !== sessionId) return;
    void lease.store.refreshPlans();
  }, [lease, sessionId, snapshot?.sessionId, state.planDirectoryRevision]);

  useEffect(() => {
    if (sessionId === null && prewarmBinding && state.status === "error") {
      logger.warn("[v4-draft-prewarm] Could not subscribe to the prepared session", {
        prewarmSessionId: prewarmBinding.sessionId,
        lastError: state.lastError ?? null,
      });
      prewarmBinding.discard();
    }
  }, [prewarmBinding, sessionId, state.lastError, state.status]);

  useEffect(() => {
    if (
      !selectionSideChat ||
      state.status !== "error" ||
      !state.lastError?.includes("sessionNotFound")
    ) {
      return;
    }
    onSelectionSideChatUnavailable?.();
  }, [onSelectionSideChatUnavailable, selectionSideChat, state.lastError, state.status]);

  const { handleRetrySubscribe, handleLoadOlder } = useSessionPaneLeaseLoaders({ lease });
  const { handleLoadAllOlder } = useSessionPaneHandleLoadAllOlder({
    lease,
    snapshotLogEpoch: snapshot?.logEpoch,
  });

  useEffect(() => {
    if (
      !sessionId ||
      !lease?.store ||
      !shouldAutoLoadIncompleteLeadingTurn(snapshot, state.loadingOlder)
    ) {
      return;
    }
    const firstRowId = snapshot?.rows.window[0]?.rowId;
    if (firstRowId === undefined) return;
    const cursorKey = `${sessionId}:${state.subscriptionId ?? "connecting"}:${firstRowId}`;
    if (autoLoadIncompleteTurnCursorRef.current === cursorKey) return;
    autoLoadIncompleteTurnCursorRef.current = cursorKey;
    logger.debug("[v4-pane] Cold and fast turn Not complete, automatically repaired earlier", {
      firstRowId,
      sessionId,
      turnId: snapshot?.rows.window[0]?.turnId,
    });
    void lease.store.loadOlder();
  }, [lease, sessionId, snapshot, state.loadingOlder, state.subscriptionId]);

  const { connecting, queueEditActiveForCurrentComposer } = resolveConnectionStatusProjections({
    sessionId,
    state,
    snapshot,
    queueEditOperation,
    workspaceKey,
  });
  const { errored } = resolveErrored({ sessionId, state });
  useRouteRestore({
    errored,
    error: state.lastError ?? "",
    sessionId,
    workspacePath,
    workspaceIdentity: workspaceIdentity ?? undefined,
    retry: handleRetrySubscribe,
    agentService: orvletAgentService,
  });
  const { handleManualReconnect, reconnectWindowKey } = useSessionPaneHandleManualReconnect({
    handleRetrySubscribe,
    orvletAgentService,
    workspaceIdentity,
    workspacePath,
  });
  const { subscriptionDown } = resolveSubscriptionDown({ sessionId, state });
  const autoReconnect = useAutoReconnect({
    active: subscriptionDown,
    error: state.lastError,
    retry: handleRetrySubscribe,
    windowKey: reconnectWindowKey,
  });

  const { recoverableCommand } = resolveRecoverableCommand({ recoverableCommands });
  const { handleDismissPendingRecovery } = useSessionPaneHandleDismissPendingRecovery({
    recoverableCommand,
  });
  const { handleResendPendingCommand } = useSessionPaneHandleResendPendingCommand({
    recoverableCommand,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    workspaceKey,
    dispatchCommand,
    handleDraftSessionCreated,
  });

  return {
    showModelChangeNotice,
    handleRetrySubscribe,
    handleLoadOlder,
    handleLoadAllOlder,
    connecting,
    queueEditActiveForCurrentComposer,
    errored,
    handleManualReconnect,
    autoReconnect,
    recoverableCommand,
    handleDismissPendingRecovery,
    handleResendPendingCommand,
  };
}
