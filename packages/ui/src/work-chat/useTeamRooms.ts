// The rooms snapshot and live per-bot streaming state of one project for Work Chat surfaces
// (specs/bot-rooms.md, "Live push and streaming transcript updates"). Local Host owns the state;
// this hook subscribes to Host push & stream events scoped strictly by canonical workspace
// identity (`workspaceIdentity?.trim() || workspacePath`) and uses safe focus/visibility/online
// refreshes as its reconnect fallback instead of blind 3-second polling.
import { useCallback, useEffect, useRef, useState } from "react";
import type { ITeamRoomsService, TeamRoomsSnapshot } from "@orvlet/services";
import { logger } from "@/logger.js";
import type { TeamBoardProject } from "@/agent-manager/teamBoardModel.js";
import {
  applyTeamRoomStreamEvent,
  normalizeTeamRoomsSnapshot,
  pruneStreamsForSnapshot,
  teamRoomsWorkspaceKey,
  type TeamRoomStreamsByRoom,
} from "@/work-chat/teamRoomsLiveState.js";

const EMPTY_STREAMS_BY_ROOM: TeamRoomStreamsByRoom = new Map();

/** The rooms snapshot and live streaming state of one project, updated via Host push events. */
export function useTeamRooms(service: ITeamRoomsService | null, project: TeamBoardProject | null) {
  const workspacePath = project?.workspacePath ?? null;
  const workspaceIdentity = project?.workspaceIdentity;
  const workspaceKey = workspacePath ? teamRoomsWorkspaceKey({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) }) : null;

  const [snapshot, setSnapshotState] = useState<TeamRoomsSnapshot | null>(null);
  const [streams, setStreams] = useState<TeamRoomStreamsByRoom>(EMPTY_STREAMS_BY_ROOM);
  const [error, setError] = useState<string | null>(null);

  const lastRevisionRef = useRef(0);
  const inFlightRefreshRef = useRef(false);
  const disposedRef = useRef(false);

  const applySnapshot = useCallback((next: TeamRoomsSnapshot | null) => {
    if (next === null) {
      setSnapshotState(null);
      setStreams(EMPTY_STREAMS_BY_ROOM);
      return;
    }
    const normalized = normalizeTeamRoomsSnapshot(next);
    setSnapshotState(normalized);
    setStreams((current) => pruneStreamsForSnapshot(current, normalized));
  }, []);

  const setSnapshot = useCallback(
    (value: TeamRoomsSnapshot | null | ((previous: TeamRoomsSnapshot | null) => TeamRoomsSnapshot | null)) => {
      if (typeof value === "function") {
        setSnapshotState((previous) => {
          const next = value(previous);
          return next ? normalizeTeamRoomsSnapshot(next) : null;
        });
        return;
      }
      applySnapshot(value);
    },
    [applySnapshot],
  );

  const refresh = useCallback(async () => {
    if (!service || !workspacePath || inFlightRefreshRef.current) return;
    inFlightRefreshRef.current = true;
    try {
      const next = await service.getTeamRooms({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) });
      if (disposedRef.current) return;
      applySnapshot(next);
      setError(null);
    } catch (cause) {
      if (disposedRef.current) return;
      const message = cause instanceof Error ? cause.message : String(cause);
      logger.warn("[team-rooms] could not read the rooms", { error: message });
      setError(message);
    } finally {
      inFlightRefreshRef.current = false;
    }
  }, [applySnapshot, service, workspaceIdentity, workspacePath]);

  useEffect(() => {
    disposedRef.current = false;
    lastRevisionRef.current = 0;
    inFlightRefreshRef.current = false;
    setSnapshotState(null);
    setStreams(EMPTY_STREAMS_BY_ROOM);
    setError(null);
    if (!service || !workspacePath || !workspaceKey) return;

    const changedSub =
      typeof service.onDidChangeTeamRooms === "function"
        ? service.onDidChangeTeamRooms((event) => {
            if (disposedRef.current || event.workspaceKey !== workspaceKey) return;
            if (event.revision < lastRevisionRef.current) return;
            lastRevisionRef.current = event.revision;
            applySnapshot(event.snapshot);
            setError(null);
          })
        : null;

    const streamSub =
      typeof service.onDidStreamTeamRoom === "function"
        ? service.onDidStreamTeamRoom((event) => {
            if (disposedRef.current || event.workspaceKey !== workspaceKey) return;
            setStreams((current) => applyTeamRoomStreamEvent(current, event));
          })
        : null;

    // Subscribe first, then fetch the initial snapshot so changes during startup are not missed.
    void refresh();

    const refreshOnReconnect = () => {
      if (!disposedRef.current) void refresh();
    };
    const refreshOnVisibility = () => {
      if (!disposedRef.current && document.visibilityState === "visible") void refresh();
    };
    window.addEventListener("focus", refreshOnReconnect);
    window.addEventListener("online", refreshOnReconnect);
    document.addEventListener("visibilitychange", refreshOnVisibility);

    return () => {
      disposedRef.current = true;
      changedSub?.dispose();
      streamSub?.dispose();
      window.removeEventListener("focus", refreshOnReconnect);
      window.removeEventListener("online", refreshOnReconnect);
      document.removeEventListener("visibilitychange", refreshOnVisibility);
    };
  }, [applySnapshot, refresh, service, workspaceKey, workspacePath]);

  return { snapshot, setSnapshot, streams, error, refresh };
}
