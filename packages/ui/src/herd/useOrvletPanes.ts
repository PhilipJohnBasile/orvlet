// The endpoint Local Host owns pane status; this hook holds only its watched projection.
import { useEffect, useState } from "react";
import type { IHerdPaneService, OrvletPaneView } from "@orvlet/services";
import { logger } from "@/logger.js";

interface PaneWatchState {
  service: IHerdPaneService | null | undefined;
  revision: number;
  panes: OrvletPaneView[];
  status: "connecting" | "live" | "disconnected";
}

export function useOrvletPaneWatch(
  service: IHerdPaneService | null | undefined,
  revision = 0,
): Pick<PaneWatchState, "panes" | "status"> {
  const [state, setState] = useState<PaneWatchState | null>(null);
  useEffect(() => {
    if (!service) return;
    let disposed = false;
    let eventReceived = false;
    const publish = (panes: OrvletPaneView[], status: PaneWatchState["status"]) => {
      if (!disposed) setState({ service, revision, panes, status });
    };
    const subscription = service.onDidChangeOrvletPanes((next) => {
      eventReceived = true;
      publish(next, "live");
    });
    void service.watchOrvletPanes().then(
      (initial) => {
        if (!eventReceived) publish(initial, "live");
      },
      (error: unknown) => {
        if (!disposed) {
          publish([], "disconnected");
          logger.warn("[herd] could not follow terminal panes", error);
        }
      },
    );
    return () => {
      disposed = true;
      subscription.dispose();
      void service.unwatchOrvletPanes().catch(() => undefined);
    };
  }, [service, revision]);
  // Hide the previous endpoint immediately, before effect cleanup or the next snapshot resolves.
  if (!state || state.service !== service || state.revision !== revision) {
    return { panes: [], status: service ? "connecting" : "disconnected" };
  }
  return state;
}

export function useOrvletPanes(service: IHerdPaneService | null | undefined): OrvletPaneView[] {
  return useOrvletPaneWatch(service).panes;
}
