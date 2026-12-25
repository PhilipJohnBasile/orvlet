import { resolveWorkspaceKey } from "@orvlet/shared";
import type { Event, IDisposable } from "@orvlet/rpc";

export interface CrossSessionIdleOwnerTarget {
  sessionId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

interface CrossSessionIdleWaitOptions {
  target: CrossSessionIdleOwnerTarget;
  signal?: AbortSignal;
  timeoutMs: number;
  initiallyRunning: boolean;
  readInitialState(): Promise<{ live: boolean; running: boolean }>;
  onTurnStarted: Event<CrossSessionIdleOwnerTarget>;
  onReady: Event<CrossSessionIdleOwnerTarget>;
  /** Only authoritative route removal, never ordinary turn terminal events. */
  onRouteLost: Event<CrossSessionIdleOwnerTarget>;
}

type Outcome = "idle" | "timeout" | "stale_target";

/** One adapter-owned idle wait. Subscribe before lookup; retain no target task state. */
export function waitForCrossSessionIdleOwner(options: CrossSessionIdleWaitOptions): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let qualified = false;
    let sawTurnStart = options.initiallyRunning;
    let pendingReady = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const subscriptions: IDisposable[] = [];
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      for (const subscription of subscriptions.splice(0)) subscription.dispose();
      options.signal?.removeEventListener("abort", abort);
    };
    const finish = (outcome: Outcome) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const abort = () => fail(options.signal?.reason ?? new DOMException("The idle wait was cancelled.", "AbortError"));
    const matches = (target: CrossSessionIdleOwnerTarget) =>
      target.sessionId === options.target.sessionId &&
      resolveWorkspaceKey(target) === resolveWorkspaceKey(options.target) &&
      (!options.target.remoteSessionId || target.remoteSessionId === options.target.remoteSessionId);
    const subscribe = (event: Event<CrossSessionIdleOwnerTarget>, listener: (target: CrossSessionIdleOwnerTarget) => void) => {
      if (settled) return;
      const subscription = event(listener);
      // Emitter may emit synchronously in onWillAddFirstListener before returning its disposable.
      if (settled) subscription.dispose();
      else subscriptions.push(subscription);
    };
    if (options.signal?.aborted) { abort(); return; }
    options.signal?.addEventListener("abort", abort, { once: true });
    timer = setTimeout(() => finish("timeout"), Math.max(1, Math.min(20_000, Math.trunc(options.timeoutMs))));
    try {
      subscribe(options.onTurnStarted, target => {
        if (settled || !matches(target)) return;
        sawTurnStart = true;
        pendingReady = false;
      });
      subscribe(options.onReady, target => {
        if (settled || !matches(target)) return;
        pendingReady = true;
        if (qualified && sawTurnStart) finish("idle");
      });
      subscribe(options.onRouteLost, target => {
        if (!settled && matches(target)) finish("stale_target");
      });
    } catch (error) { fail(error); }
    if (settled) return;
    void Promise.resolve().then(() => {
      if (settled) return undefined;
      return options.readInitialState();
    }).then(state => {
      if (settled || !state) return;
      if (!state.live) { finish("stale_target"); return; }
      sawTurnStart ||= state.running;
      qualified = true;
      if (sawTurnStart && pendingReady) finish("idle");
    }, fail);
  });
}
