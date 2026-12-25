import { useCallback, useEffect, useReducer, useRef } from "react";
import { useOrvletSessionStore } from "@/store/orvletSessionStore.js";

/**
 * Restoration of the window. test agent start→ready The deal 550-650ms, createSession Another hundred ms, 5s There is a sufficient amount.
 * The time is only removed, no restructuring — late to late binding it will be updated normally: effectiveSessionId and awaken the attachment.
 */
const DRAFT_RUNTIME_REBUILD_TIMEOUT_MS = 5000;

interface DraftRuntimeRebuildGateState {
  rebuilding: boolean;
  /** Pre-heating meeting when changes occur id; A different non-emptiness id It is considered to be rebuilt. */
  pendingFrom: string | null;
  /** It is used only for the timing effect Re-conducting in the “rebuilding again” period. */
  epoch: number;
}

type DraftRuntimeRebuildGateEvent =
  | { type: "runtimeRestart"; prewarmSessionId: string | null }
  | { type: "prewarmSessionChanged"; prewarmSessionId: string | null }
  | { type: "rebuildTimeout" };

const DRAFT_RUNTIME_REBUILD_GATE_IDLE: DraftRuntimeRebuildGateState = {
  epoch: 0,
  pendingFrom: null,
  rebuilding: false,
};

function reduceDraftRuntimeRebuildGate(
  state: DraftRuntimeRebuildGateState,
  event: DraftRuntimeRebuildGateEvent,
): DraftRuntimeRebuildGateState {
  switch (event.type) {
    case "runtimeRestart":
      return {
        epoch: state.epoch + 1,
        pendingFrom: event.prewarmSessionId,
        rebuilding: true,
      };
    case "prewarmSessionChanged":
      if (!state.rebuilding) return state;
      // retire Between the restructuring binding for null, This can not be removed from the ban.
      if (event.prewarmSessionId === null) return state;
      if (event.prewarmSessionId === state.pendingFrom) return state;
      return { epoch: state.epoch, pendingFrom: null, rebuilding: false };
    case "rebuildTimeout":
      if (!state.rebuilding) return state;
      return { ...state, rebuilding: false };
  }
}

interface DraftRuntimeRebuildGate {
  /** Preheating session is being rebuilt; true It must be forbidden to send, otherwise the attachment will be hanged on the missing session. */
  rebuilding: boolean;
}

/**
 * Liveness recovery can recycle the agent runtime (workspace-dispose), taking the draft
 * Not yet preheated session flushed. This hook in runtime increased by change draftRuntimeInvalidationVersion
 * Start the rebuilding and give in the rebuild window rebuilding=true for the use of the prohibited gate.
 *
 * Change the signal priority onRuntimeLifecycle of unavailable: It is in dispose The place arrived. onRuntimeRestart
 * Only in new agent process spawn it was time, and agent it is a lazy
 * start — no one asks spawn, change the notification never arrives,
 * pre-heating session never rebuilds, the attachment is always on the
 * card waitingSession, until the user is hand-to-hand sent once, it will
 * be trained
 * (observed rebuild intervals were 2.3s/6.0s/26.3s, comparable to user click timing).
 *
 * Formal session ( sessionId !== null)Not activated: that path is CLI of cold-session-resume and responsible.
 */
export function useDraftRuntimeRebuildGate(params: {
  /** Only active for the draft (sessionId === null). */
  enabled: boolean;
  workspacePath: string;
  workspaceIdentity?: string;
  /** Current prewarm session id; a new non-null value is considered a rebuild. */
  prewarmSessionId: string | null;
  onRuntimeRestart?: (listener: () => void) => () => void;
  /** Carries the exposed transport runtime; prefer it over onRuntimeRestart. */
  onRuntimeLifecycle?: (listener: (state: "available" | "unavailable") => void) => () => void;
  timeoutMs?: number;
}): DraftRuntimeRebuildGate {
  const {
    enabled,
    onRuntimeLifecycle,
    onRuntimeRestart,
    prewarmSessionId,
    timeoutMs = DRAFT_RUNTIME_REBUILD_TIMEOUT_MS,
    workspaceIdentity,
    workspacePath,
  } = params;
  const [state, dispatch] = useReducer(
    reduceDraftRuntimeRebuildGate,
    DRAFT_RUNTIME_REBUILD_GATE_IDLE,
  );

  // enabled / prewarmSessionId are kept in refs: if handleRuntimeRestart depended on them, it would change on every session id change.
  // The subscription can be cancelled and re-created; while the transport listeners are empty, upstream is disposed — in that window
  // Change events that arrive will be lost.
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const prewarmSessionIdRef = useRef(prewarmSessionId);
  prewarmSessionIdRef.current = prewarmSessionId;

  const handleRuntimeRestart = useCallback(() => {
    if (!enabledRef.current) return;
    dispatch({ prewarmSessionId: prewarmSessionIdRef.current, type: "runtimeRestart" });
    useOrvletSessionStore.getState().invalidateDraftRuntime(workspacePath, workspaceIdentity);
  }, [workspaceIdentity, workspacePath]);

  useEffect(() => {
    // A second subscription would cause the two channels to process the same change twice, building the prewarm session and duplicating the attachment once.
    if (onRuntimeLifecycle) {
      return onRuntimeLifecycle((state) => {
        // available: no action needed; when rebuild is unavailable, start and clear the prewarmSessionChanged prohibition.
        if (state === "unavailable") handleRuntimeRestart();
      });
    }
    if (!onRuntimeRestart) return;
    return onRuntimeRestart(handleRuntimeRestart);
  }, [handleRuntimeRestart, onRuntimeLifecycle, onRuntimeRestart]);

  useEffect(() => {
    dispatch({ prewarmSessionId, type: "prewarmSessionChanged" });
  }, [prewarmSessionId]);

  // Depends on epoch, not rebuilding: when rebuilding changes again, preserve rebuilding = true.
  // only epoch Changes can allow the timer to re-calculate.
  useEffect(() => {
    if (!state.rebuilding) return;
    const timer = setTimeout(() => dispatch({ type: "rebuildTimeout" }), timeoutMs);
    return () => clearTimeout(timer);
  }, [state.epoch, state.rebuilding, timeoutMs]);

  return { rebuilding: state.rebuilding };
}
