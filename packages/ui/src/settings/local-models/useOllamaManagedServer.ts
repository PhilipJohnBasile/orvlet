/**
 * The Ollama server Orvlet starts with chosen limits (specs/ollama-server-limits-row-626.md), as
 * Settings → Local models sees it. Main owns the process; this hook reads its status through
 * IPlatformService (a local read, no network), follows Main's status broadcasts and sends the
 * user's Start, Change limits and Stop. It also owns which limits dialog the page shows, so the
 * dialog outlives the runtime card or Not running entry that opened it (a failed Change limits
 * removes the card, but its error must stay visible). Platforms without `ollamaServer` get null.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  OllamaManagedServerState,
  OllamaManagedServerStatus,
  OllamaServerLimits,
} from "@orvlet/shared/ollama-managed-server";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";

export type OllamaLimitsDialogMode = "start" | "change";

/**
 * The functions keep their identity while the status changes, so a page may list them as effect
 * dependencies: Settings → Local models scans its ports in an effect that depends on `refresh`, and
 * a new `refresh` for every status answer made each answer start another scan and another read.
 */
export interface OllamaManagedServerController {
  /** Null until Main's first answer. */
  readonly status: OllamaManagedServerStatus | null;
  /** Starts Ollama with these limits; `replaceRunning` restarts Orvlet's own running server. */
  start(limits: OllamaServerLimits, replaceRunning?: boolean): Promise<OllamaManagedServerStatus>;
  stop(): Promise<OllamaManagedServerStatus>;
  /** Reads Main's status again, re-reading the user's login-shell environment (Refresh on the page). */
  refresh(): void;
  /**
   * How often Main's server settled in another state (running, stopped or failed) since this hook
   * mounted, counted per broadcast so a restart that ends where it began (running → stopping →
   * starting → running) still counts, however React batches the renders.
   */
  readonly settledChanges: number;
  /** The limits dialog the page shows (Start with limits or Change limits), if any. */
  readonly limitsDialog: OllamaLimitsDialogMode | null;
  openLimitsDialog(mode: OllamaLimitsDialogMode): void;
  closeLimitsDialog(): void;
}

export function useOllamaManagedServer(options: { enabled?: boolean } = {}): OllamaManagedServerController | null {
  const platformApi = useOptionalPlatform()?.ollamaServer;
  const api = options.enabled === false ? undefined : platformApi;
  const [status, setStatus] = useState<OllamaManagedServerStatus | null>(null);
  const [settledChanges, setSettledChanges] = useState(0);
  const [limitsDialog, setLimitsDialog] = useState<OllamaLimitsDialogMode | null>(null);
  // A broadcast is newer than a read that was already in flight when it arrived.
  const generation = useRef(0);
  const lastState = useRef<OllamaManagedServerState | null>(null);

  const apply = useCallback((next: OllamaManagedServerStatus) => {
    const before = lastState.current;
    lastState.current = next.state;
    if (before !== null && before !== next.state && SETTLED_STATES.has(next.state)) setSettledChanges((count) => count + 1);
    setStatus(next);
  }, []);

  const read = useCallback(
    (refreshEnvironment: boolean) => {
      if (!api) return;
      const requested = generation.current;
      void api
        .getStatus(refreshEnvironment ? { refreshEnvironment: true } : undefined)
        .then((next) => {
          if (generation.current === requested) apply(next);
        })
        .catch((error: unknown) => logger.warn("[useOllamaManagedServer] Reading the Ollama server status failed", error));
    },
    [api, apply],
  );

  useEffect(() => {
    if (!api) {
      lastState.current = null;
      setStatus(null);
      return;
    }
    let disposed = false;
    const unsubscribe = api.onStatusChanged((next) => {
      if (disposed) return;
      generation.current += 1;
      apply(next);
    });
    read(false);
    return () => {
      disposed = true;
      generation.current += 1;
      unsubscribe();
    };
  }, [api, read]);

  // Stable across status changes (see OllamaManagedServerController).
  const settle = useCallback(
    (next: OllamaManagedServerStatus) => {
      generation.current += 1;
      apply(next);
      return next;
    },
    [apply],
  );
  const start = useCallback(
    async (limits: OllamaServerLimits, replaceRunning?: boolean) => {
      if (!api) throw new Error(OLLAMA_SERVER_UNAVAILABLE);
      return settle(await api.start({ limits, ...(replaceRunning ? { replaceRunning: true } : {}) }));
    },
    [api, settle],
  );
  const stop = useCallback(async () => {
    if (!api) throw new Error(OLLAMA_SERVER_UNAVAILABLE);
    return settle(await api.stop());
  }, [api, settle]);
  const refresh = useCallback(() => read(true), [read]);
  const closeLimitsDialog = useCallback(() => setLimitsDialog(null), []);

  return useMemo(() => {
    if (!api) return null;
    return {
      status,
      start,
      stop,
      refresh,
      settledChanges,
      limitsDialog,
      openLimitsDialog: setLimitsDialog,
      closeLimitsDialog,
    };
  }, [api, status, start, stop, refresh, settledChanges, limitsDialog, closeLimitsDialog]);
}

const OLLAMA_SERVER_UNAVAILABLE = "Starting Ollama with limits is not available here.";

const SETTLED_STATES: ReadonlySet<OllamaManagedServerState> = new Set(["running", "stopped", "failed"]);

/**
 * Calls `onSettled` after Main's server settled in another state (running, stopped or failed;
 * `controller.settledChanges`), from this window's action, another window's, or an exit Orvlet did
 * not ask for. Settings → Local models scans its loopback ports again then, so it never shows a
 * card for a server that stopped or omits the one that started. The first status read is not a
 * change, and status reads never broadcast, so the scan cannot loop.
 */
export function useOllamaServerSettledChange(
  controller: Pick<OllamaManagedServerController, "settledChanges"> | null | undefined,
  onSettled: () => void,
): void {
  const callback = useRef(onSettled);
  useEffect(() => {
    callback.current = onSettled;
  });
  const settledChanges = controller?.settledChanges ?? 0;
  const seen = useRef(settledChanges);
  useEffect(() => {
    if (settledChanges === seen.current) return;
    seen.current = settledChanges;
    callback.current();
  }, [settledChanges]);
}
