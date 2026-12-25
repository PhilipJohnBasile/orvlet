// Settings → Bot: the opt-in proactive watcher (specs/proactive-watcher.md, row 1757). The Local
// Host owns the file, the schedule and the Work chat delivery; this hook keeps only the last view.
import { useCallback, useEffect, useState } from "react";
import type {
  IProactiveWatcherService,
  ProactiveWatcherCheckView,
  ProactiveWatcherView,
} from "@orvlet/services";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useTabStore } from "@/store/TabStoreProvider.js";
import { logger } from "@/logger.js";

export interface ProactiveWatcherRoomOption {
  id: string;
  title: string;
  channel: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface ProactiveWatcherState {
  unavailable: boolean;
  view: ProactiveWatcherView | null;
  rooms: ProactiveWatcherRoomOption[];
  loadError: string | null;
  refresh: () => Promise<void>;
  update: (settings: Parameters<IProactiveWatcherService["updateWatcher"]>[0]) => Promise<ProactiveWatcherView>;
  checkNow: () => Promise<ProactiveWatcherCheckView>;
  answer: (actionId: string, approve: boolean) => Promise<void>;
  rateItem: (itemId: string, useful: boolean) => Promise<void>;
}

export function useProactiveWatcherService(): IProactiveWatcherService | null {
  return useOptionalBaseWorkspaceServices()?.proactiveWatcherService ?? null;
}

export function useProactiveWatcher(): ProactiveWatcherState {
  const services = useOptionalBaseWorkspaceServices();
  const service = services?.proactiveWatcherService ?? null;
  const roomsService = services?.teamRoomsService ?? null;
  const workspacePath = useTabStore((state) => state.activeWorkspacePath);
  const workspaceIdentity = useTabStore((state) => state.activeWorkspaceIdentity);
  const [view, setView] = useState<ProactiveWatcherView | null>(null);
  const [rooms, setRooms] = useState<ProactiveWatcherRoomOption[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!service) return;
    try {
      setView(await service.getWatcher());
      setLoadError(null);
    } catch (error) {
      logger.warn("[proactive-watcher] reading the watcher failed", error);
      setLoadError(error instanceof Error ? error.message : String(error));
    }
  }, [service]);

  useEffect(() => {
    if (!service) return;
    void refresh();
    const timer = setInterval(() => void refresh(), 20_000);
    window.addEventListener("focus", refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [service, refresh]);

  useEffect(() => {
    if (!roomsService || !workspacePath) {
      setRooms([]);
      return;
    }
    let live = true;
    const cleanIdentity = workspaceIdentity?.trim() || undefined;
    roomsService
      .getTeamRooms({ workspacePath, ...(cleanIdentity ? { workspaceIdentity: cleanIdentity } : {}) })
      .then((snapshot) => {
        if (!live) return;
        setRooms(
          snapshot.rooms
            .filter((room) => !room.archived)
            .map((room) => ({
              id: room.id,
              title: room.title,
              channel: room.channel,
              workspacePath,
              ...(cleanIdentity ? { workspaceIdentity: cleanIdentity } : {}),
            })),
        );
      })
      .catch(() => {
        if (live) setRooms([]);
      });
    return () => {
      live = false;
    };
  }, [roomsService, workspacePath, workspaceIdentity]);

  const update = useCallback<ProactiveWatcherState["update"]>(
    async (settings) => {
      if (!service) throw new Error("The proactive watcher is not available in this window.");
      const next = await service.updateWatcher(settings);
      setView(next);
      return next;
    },
    [service],
  );

  const checkNow = useCallback(async () => {
    if (!service) throw new Error("The proactive watcher is not available in this window.");
    const result = await service.checkNow();
    await refresh();
    return result;
  }, [service, refresh]);

  const answer = useCallback(
    async (actionId: string, approve: boolean) => {
      if (!service) throw new Error("The proactive watcher is not available in this window.");
      const result = await service.answerWatcherAction({ actionId, approve });
      await refresh();
      if (!result.ok) throw new Error(result.message ?? "The action could not be answered.");
    },
    [service, refresh],
  );
  const rateItem = useCallback(
    async (itemId: string, useful: boolean) => {
      if (!service) throw new Error("The proactive watcher is not available in this window.");
      setView(await service.rateWatcherItem({ itemId, useful }));
    },
    [service],
  );


  return { unavailable: !service, view, rooms, loadError, refresh, update, checkNow, answer, rateItem };
}
