// The user's dot on this Mac (specs/dots.md), read and changed through the Local Host's dot
// service. The Host owns the settings file and the research automation; this hook keeps no copy
// beyond the last view it received.
import { useCallback, useEffect, useState } from "react";
import type { DotActivityEntry, DotEdition, DotFollowUp, DotView } from "@orvlet/shared";
import type { IDotService } from "@orvlet/services";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";

export interface DotState {
  /** The Host has no bot service (for example an older Host). */
  unavailable: boolean;
  view: DotView | null;
  activity: DotActivityEntry[];
  /** The newest research editions and the follow-ups (specs/dots.md); empty on an older Host. */
  editions: DotEdition[];
  followUps: DotFollowUp[];
  loadError: string | null;
  /** Runs a service call, then refreshes the view and the activity. Errors are rethrown. */
  run: <T>(call: (service: IDotService) => Promise<T>) => Promise<T>;
  refresh: () => Promise<void>;
}

export function useDotService(): IDotService | null {
  const services = useOptionalBaseWorkspaceServices();
  return services?.dotService ?? null;
}

export function useDot(): DotState {
  const service = useDotService();
  const [view, setView] = useState<DotView | null>(null);
  const [activity, setActivity] = useState<DotActivityEntry[]>([]);
  const [editions, setEditions] = useState<DotEdition[]>([]);
  const [followUps, setFollowUps] = useState<DotFollowUp[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!service) return;
    try {
      const [nextView, nextActivity] = await Promise.all([service.getDot(), service.listActivity()]);
      setView(nextView);
      setActivity(nextActivity);
      setLoadError(null);
      // Editions read the research tasks; a failure leaves the rest of the section usable.
      const [nextEditions, nextFollowUps] = await Promise.all([
        service.listEditions().catch((error: unknown): DotEdition[] => {
          logger.warn("[dots] reading the editions failed", error);
          return [];
        }),
        service.listFollowUps().catch((error: unknown): DotFollowUp[] => {
          logger.warn("[dots] reading the follow-ups failed", error);
          return [];
        }),
      ]);
      setEditions(nextEditions);
      setFollowUps(nextFollowUps);
    } catch (error) {
      logger.warn("[dots] reading the bot failed", error);
      setLoadError(error instanceof Error ? error.message : String(error));
    }
  }, [service]);

  useEffect(() => {
    if (!service) return;
    void refresh();
    const subscription = service.onDidChangeDot((next) => setView(next));
    // Research runs change without an event from this service; re-read while the page is shown.
    const timer = setInterval(() => void refresh(), 20_000);
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => {
      subscription.dispose();
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [service, refresh]);

  const run = useCallback(
    async <T,>(call: (target: IDotService) => Promise<T>): Promise<T> => {
      if (!service) throw new Error("Your bot is not available in this window.");
      const result = await call(service);
      await refresh();
      return result;
    },
    [service, refresh],
  );

  return { unavailable: !service, view, activity, editions, followUps, loadError, run, refresh };
}
