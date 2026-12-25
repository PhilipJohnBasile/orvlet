/**
 * Managed external engine installs as Settings → Local models sees them
 * (specs/managed-engine-installs-row-1631.md). Main owns the installs and the engine process;
 * this hook reads their status through IPlatformService (a local read, no network), follows
 * Main's broadcasts and sends the user's explicit commands. Platforms without `managedEngines`
 * get null. Status reads never broadcast, so following broadcasts cannot loop.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ManagedEngineServerState, ManagedEnginesStatus } from "@orvlet/shared/managed-engine-installs";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";

export type ManagedEnginesApi = NonNullable<NonNullable<ReturnType<typeof useOptionalPlatform>>["managedEngines"]>;

export interface ManagedEnginesController {
  /** Null until Main's first answer. */
  readonly status: ManagedEnginesStatus | null;
  readonly api: ManagedEnginesApi;
  /** Runs one command; its status answer replaces the shown status. Rejects with a plain message. */
  run(command: (api: ManagedEnginesApi) => Promise<ManagedEnginesStatus>): Promise<ManagedEnginesStatus>;
  refresh(): void;
  /** Counts server changes into running, stopped or failed, so the page scans its ports again. */
  readonly settledChanges: number;
}

/** Electron prefixes a rejected invoke with the channel name; the user sees Main's sentence. */
export function plainManagedEngineError(reason: unknown): string {
  const message = reason instanceof Error ? reason.message : String(reason);
  return message.replace(/^Error invoking remote method '[^']+': (Error: )?/u, "");
}

const SETTLED: ReadonlySet<ManagedEngineServerState> = new Set(["running", "stopped", "failed"]);

export function useManagedEngines(): ManagedEnginesController | null {
  const api = useOptionalPlatform()?.managedEngines;
  const [status, setStatus] = useState<ManagedEnginesStatus | null>(null);
  const [settledChanges, setSettledChanges] = useState(0);
  const generation = useRef(0);
  const lastStates = useRef<Map<string, ManagedEngineServerState>>(new Map());

  const apply = useCallback((next: ManagedEnginesStatus) => {
    let changed = false;
    for (const engine of next.engines) {
      const before = lastStates.current.get(engine.engine);
      if (before !== undefined && before !== engine.server.state && SETTLED.has(engine.server.state)) changed = true;
      lastStates.current.set(engine.engine, engine.server.state);
    }
    if (changed) setSettledChanges((count) => count + 1);
    setStatus(previous => previous?.updates && next.updates && previous.updates.revision > next.updates.revision ? {...next,updates:previous.updates} : next);
  }, []);

  const refresh = useCallback(() => {
    if (!api) return;
    const requested = generation.current;
    void api
      .getStatus()
      .then((next) => {
        if (generation.current === requested) apply(next);
      })
      .catch((error: unknown) => logger.warn("[useManagedEngines] Reading managed engines failed", error));
  }, [api, apply]);

  useEffect(() => {
    if (!api) {
      setStatus(null);
      return;
    }
    let disposed = false;
    const unsubscribe = api.onStatusChanged((next) => {
      if (disposed) return;
      generation.current += 1;
      apply(next);
    });
    refresh();
    return () => {
      disposed = true;
      generation.current += 1;
      unsubscribe();
    };
  }, [api, apply, refresh]);

  const run = useCallback(
    async (command: (api: ManagedEnginesApi) => Promise<ManagedEnginesStatus>) => {
      if (!api) throw new Error("Managed engines are not available here.");
      try {
        const next = await command(api);
        generation.current += 1;
        apply(next);
        return next;
      } catch (error) {
        // Main broadcasts the failure state; read it so the card shows the message and output.
        refresh();
        throw new Error(plainManagedEngineError(error));
      }
    },
    [api, apply, refresh],
  );

  return useMemo(() => (api ? { status, api, run, refresh, settledChanges } : null), [api, status, run, refresh, settledChanges]);
}
