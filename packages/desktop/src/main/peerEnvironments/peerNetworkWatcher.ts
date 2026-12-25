// Triggers for re-checking earlier routes (specs/peer-environments.md, "Routes"): a change of the
// network interfaces, returning to the app, and a once-a-minute timer. Pure timers; no network here.
import { networkSignature, type RouteRecheckReason } from "@orvlet/shared/peer-environments";

export const NETWORK_POLL_MS = 10_000;
export const RECHECK_TICK_MS = 60_000;
/** Resume and focus events closer together than this are one event. */
export const EVENT_RECHECK_FLOOR_MS = 5_000;

export class PeerNetworkWatcher {
  private lastEventAt = 0;
  private signature: string | null = null;
  private poll: NodeJS.Timeout | null = null;
  private tick: NodeJS.Timeout | null = null;

  constructor(
    private readonly deps: {
      interfaces: () => Record<string, ReadonlyArray<{ address: string; internal?: boolean }>>;
      now: () => number;
      onEvent: (reason: RouteRecheckReason) => Promise<void>;
      shouldRun?: () => boolean;
    },
  ) {}

  private allowed(): boolean {
    return this.deps.shouldRun ? this.deps.shouldRun() : true;
  }

  isRunning(): boolean {
    return this.poll !== null || this.tick !== null;
  }

  start(): void {
    if (!this.allowed()) {
      this.stop();
      return;
    }
    if (this.poll !== null || this.tick !== null) return;
    this.signature = networkSignature(this.deps.interfaces());
    this.poll = setInterval(() => {
      if (!this.allowed()) {
        this.stop();
        return;
      }
      const next = networkSignature(this.deps.interfaces());
      const changed = this.signature !== null && next !== this.signature;
      this.signature = next;
      if (changed) void this.deps.onEvent("network-change");
    }, NETWORK_POLL_MS);
    this.tick = setInterval(() => {
      if (!this.allowed()) {
        this.stop();
        return;
      }
      void this.deps.onEvent("timer");
    }, RECHECK_TICK_MS);
    this.poll.unref();
    this.tick.unref();
  }

  stop(): void {
    if (this.poll) clearInterval(this.poll);
    if (this.tick) clearInterval(this.tick);
    this.poll = null;
    this.tick = null;
    this.signature = null;
  }

  sync(): void {
    if (this.allowed()) this.start();
    else this.stop();
  }

  noteResume(): Promise<void> {
    if (!this.allowed()) {
      this.stop();
      return Promise.resolve();
    }
    const now = this.deps.now();
    if (now - this.lastEventAt < EVENT_RECHECK_FLOOR_MS) return Promise.resolve();
    this.lastEventAt = now;
    return this.deps.onEvent("resume");
  }
}
