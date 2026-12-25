// Rooms (specs/model-rooms.md): projections of the Local Host's rooms. The Host owns every room;
// these hooks keep the latest listed or announced snapshots and the streaming text of the turn in
// flight, which the next snapshot replaces.
import { useEffect, useState } from "react";
import type { RoomListItem, RoomSnapshot } from "@orvlet/shared/model-rooms";
import type { IRoomService, RoomWorkspaceRef } from "@orvlet/services";
import { logger } from "@/logger.js";

/** Rooms of the project and global rooms, newest first, refreshed on every change. */
export function useRoomList(
  service: IRoomService | null | undefined,
  workspace: RoomWorkspaceRef,
  query: string,
): { rooms: RoomListItem[]; loading: boolean } {
  const [rooms, setRooms] = useState<RoomListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const { workspacePath, workspaceIdentity } = workspace;
  useEffect(() => {
    if (!service) return;
    let disposed = false;
    let pending: ReturnType<typeof setTimeout> | null = null;
    const load = () => {
      void service
        .listRooms({ workspace: { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) }, query })
        .then((listed) => {
          if (!disposed) {
            setRooms(listed);
            setLoading(false);
          }
        })
        .catch((error: unknown) => {
          logger.warn("[rooms] could not list rooms", error);
          if (!disposed) setLoading(false);
        });
    };
    // Snapshots arrive often while a room runs; the list only needs a refresh now and then.
    const schedule = () => {
      if (pending) return;
      pending = setTimeout(() => {
        pending = null;
        load();
      }, 400);
    };
    const changed = service.onDidChangeRoom(schedule);
    const deleted = service.onDidDeleteRoom(schedule);
    load();
    return () => {
      disposed = true;
      if (pending) clearTimeout(pending);
      changed.dispose();
      deleted.dispose();
    };
  }, [query, service, workspaceIdentity, workspacePath]);
  return { rooms, loading };
}

/** One room, kept in sync with the Host; `streaming` maps a message id to its text so far. */
export function useRoom(
  service: IRoomService | null | undefined,
  roomId: string | null,
): { room: RoomSnapshot | null; streaming: Record<string, string>; missing: boolean } {
  const [room, setRoom] = useState<RoomSnapshot | null>(null);
  const [streaming, setStreaming] = useState<Record<string, string>>({});
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    setRoom(null);
    setStreaming({});
    setMissing(false);
    if (!service || !roomId) return;
    let disposed = false;
    const changed = service.onDidChangeRoom((next) => {
      if (disposed || next.roomId !== roomId) return;
      setRoom((current) => (current && current.updatedAt > next.updatedAt ? current : next));
      // A snapshot carries the text so far; keep streaming only for messages still in flight.
      setStreaming((current) => {
        const live = new Set(next.messages.filter((message) => message.status === "streaming").map((message) => message.id));
        for (const entry of next.run.typing ?? []) live.add(entry.messageId);
        const kept = Object.fromEntries(Object.entries(current).filter(([id]) => live.has(id)));
        return Object.keys(kept).length === Object.keys(current).length ? current : kept;
      });
    });
    const streamed = service.onDidStreamRoom((event) => {
      if (disposed || event.roomId !== roomId) return;
      setStreaming((current) => ({ ...current, [event.messageId]: event.text }));
    });
    const deleted = service.onDidDeleteRoom((event) => {
      if (!disposed && event.roomId === roomId) setMissing(true);
    });
    void service
      .getRoom({ roomId })
      .then((current) => {
        if (disposed) return;
        if (!current) setMissing(true);
        else setRoom((existing) => (existing && existing.updatedAt >= current.updatedAt ? existing : current));
      })
      .catch((error: unknown) => logger.warn("[rooms] could not read the room", error));
    return () => {
      disposed = true;
      changed.dispose();
      streamed.dispose();
      deleted.dispose();
    };
  }, [roomId, service]);
  return { room, streaming, missing };
}
