// herdr sessions in the Agent Manager (specs/herdr-integration.md): lists the user's herdr sockets
// and follows each available one while the section is mounted. The Local Host owns the connections.
import { useEffect, useState } from "react";
import type { HerdrSessionInfo, HerdrSessionState, IHerdService } from "@orvlet/services";
import { logger } from "@/logger.js";

export interface HerdrSessionEntry {
  info: HerdrSessionInfo;
  state: HerdrSessionState;
}

export function useHerdrSessions(service: IHerdService | null | undefined): HerdrSessionEntry[] {
  const [entries, setEntries] = useState<HerdrSessionEntry[]>([]);
  useEffect(() => {
    if (!service) return;
    let disposed = false;
    const watched: string[] = [];
    const subscription = service.onDidChangeHerdrSession((change) => {
      if (disposed) return;
      setEntries((current) =>
        current.map((entry) => (entry.info.socketPath === change.socketPath ? { ...entry, state: change.state } : entry)),
      );
    });
    void service
      .listHerdrSessions()
      .then(async (sessions) => {
        if (disposed) return;
        setEntries(sessions.map((info) => ({ info, state: info.available ? { status: "connecting" } : { status: "off" } })));
        for (const info of sessions.filter((session) => session.available)) {
          watched.push(info.socketPath);
          const state = await service.watchHerdrSession({ socketPath: info.socketPath });
          if (disposed) return;
          setEntries((current) =>
            current.map((entry) => (entry.info.socketPath === info.socketPath && entry.state.status === "connecting" ? { ...entry, state } : entry)),
          );
        }
      })
      .catch((error: unknown) => logger.warn("[herd] could not list herdr sessions", error));
    return () => {
      disposed = true;
      subscription.dispose();
      for (const socketPath of watched) void service.unwatchHerdrSession({ socketPath }).catch(() => undefined);
    };
  }, [service]);
  return entries;
}
