// Settings → Connectors → CalDAV calendars (specs/caldav-calendar-accounts.md, row 3239): the Local
// Host's CalDAV service. Reading state contacts nothing; only the user's sync and write commands do.
import { useCallback, useEffect, useRef, useState } from "react";
import type { CalDavCommand, CalDavCommandResult, CalDavState } from "@orvlet/shared/caldav";
import { useOptionalServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";

export interface CalDavHook {
  state: CalDavState | null;
  available: boolean;
  refresh: () => Promise<void>;
  run: (command: CalDavCommand) => Promise<CalDavCommandResult>;
}

export function useCalDav(): CalDavHook {
  const services = useOptionalServices();
  const service = services?.calDavService;
  const [state, setState] = useState<CalDavState | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    if (!service) return;
    try {
      const next = await service.getState();
      if (alive.current) setState(next);
    } catch (error) {
      logger.warn("[caldav] state read failed", error);
    }
  }, [service]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return {
    state,
    available: Boolean(service),
    refresh,
    run: async (command) => {
      if (!service) throw new Error("CalDAV calendars are not available on this host.");
      const result = await service.run(command);
      if (alive.current) setState(result.state);
      return result;
    },
  };
}
