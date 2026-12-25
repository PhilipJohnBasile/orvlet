// One enabled channel's connection loop (specs/messaging-channels.md, "Reconnect and backoff"):
// connect, wait for the end, and decide the next start with the shared RestartBackoff. A rejected
// token or repeated fast failures stop the loop until the user asks again; nothing retries after
// that on its own. Electron-free.
import { RestartBackoff, waitForRestartDelay, type RestartBackoffOptions } from "@orvlet/shared/restart-backoff";
import type { MessagingChannelStatus } from "@orvlet/shared/messaging-channels";
import {
  ChannelConnectorError,
  type ChannelConnection,
  type ChannelConnector,
  type ChannelIdentity,
  type InboundChatMessage,
} from "./channelConnector.js";

export const CHANNEL_BACKOFF_OPTIONS: Partial<RestartBackoffOptions> = {
  initialDelayMs: 1_000,
  maxDelayMs: 60_000,
  failureWindowMs: 120_000,
  maxFailuresInWindow: 6,
  healthyAfterMs: 30_000,
};

const PLANNED_RECONNECT_FLOOR_MS = 1_000;

export interface ChannelSupervisorDeps {
  connector: ChannelConnector;
  onMessage(message: InboundChatMessage, connectedAt: number): void;
  onStatus(status: MessagingChannelStatus): void;
  onConnected?(identity: ChannelIdentity): void;
  log(message: string): void;
  now?: () => number;
  backoff?: Partial<RestartBackoffOptions>;
  random?: () => number;
}

export class ChannelSupervisor {
  private readonly backoff: RestartBackoff;
  private readonly now: () => number;
  private controller: AbortController | null = null;
  private loop: Promise<void> | null = null;
  private status: MessagingChannelStatus = { connection: "off" };
  private connection: ChannelConnection | null = null;

  constructor(private readonly deps: ChannelSupervisorDeps) {
    this.now = deps.now ?? Date.now;
    this.backoff = new RestartBackoff(deps.backoff ?? CHANNEL_BACKOFF_OPTIONS, {
      now: this.now,
      ...(deps.random ? { random: deps.random } : {}),
    });
  }

  get currentStatus(): MessagingChannelStatus {
    return this.status;
  }

  get running(): boolean {
    return this.loop !== null;
  }

  /** Starts the loop (no-op while it runs). `reset` clears a stop after failures. */
  start(reset = false): void {
    if (reset) this.backoff.reset();
    if (this.loop) return;
    const controller = new AbortController();
    this.controller = controller;
    this.loop = this.run(controller.signal).finally(() => {
      if (this.controller === controller) {
        this.controller = null;
        this.loop = null;
      }
    });
  }

  /** Aborts the loop and closes the connection; resolves when nothing runs any more. */
  async stop(): Promise<void> {
    this.controller?.abort();
    this.connection?.close();
    await this.loop;
    this.setStatus({ connection: "off", ...this.lastError() });
  }

  private lastError(): Pick<MessagingChannelStatus, "lastError" | "lastErrorAt"> {
    return {
      ...(this.status.lastError ? { lastError: this.status.lastError } : {}),
      ...(this.status.lastErrorAt ? { lastErrorAt: this.status.lastErrorAt } : {}),
    };
  }

  private setStatus(status: MessagingChannelStatus): void {
    this.status = status;
    this.deps.onStatus(status);
  }

  private fail(message: string, connection: MessagingChannelStatus["connection"], extra: Partial<MessagingChannelStatus> = {}): void {
    this.setStatus({ connection, lastError: message.slice(0, 300), lastErrorAt: this.now(), ...extra });
  }

  private async run(signal: AbortSignal): Promise<void> {
    let retryAfterMs = 0;
    while (!signal.aborted) {
      const decision = this.backoff.nextStart();
      if (decision.kind === "blocked") {
        this.fail("Stopped after repeated connection failures. Use Reconnect to try again.", "stopped");
        this.deps.log(`stopped after ${decision.failureCount} failures`);
        return;
      }
      const delayMs = Math.max(decision.delayMs, retryAfterMs);
      retryAfterMs = 0;
      if (delayMs > 0) {
        this.setStatus({ connection: "reconnecting", reconnectAt: this.now() + delayMs, ...this.lastError() });
        try {
          await waitForRestartDelay(delayMs, signal);
        } catch {
          return;
        }
      }
      this.setStatus({ connection: "connecting", ...this.lastError() });
      const startedAt = this.now();
      let connection: ChannelConnection;
      try {
        connection = await this.deps.connector.connect((message) => this.deps.onMessage(message, startedAt), signal);
      } catch (error) {
        if (signal.aborted) return;
        const failure = asConnectorError(error);
        this.deps.log(`connection failed: ${failure.message}`);
        if (failure.kind === "auth") {
          this.fail(failure.message, "stopped");
          return;
        }
        if (rateLimitExceedsMaximum(failure)) {
          this.fail(rateLimitStopMessage(failure), "stopped");
          return;
        }
        retryAfterMs = rateLimitRetryDelay(failure);
        this.fail(failure.message, "reconnecting");
        this.backoff.recordExit({ startedAt, unexpected: true });
        continue;
      }
      this.connection = connection;
      if (signal.aborted) {
        connection.close();
        return;
      }
      const connectedAt = this.now();
      this.setStatus({ connection: "connected", botName: connection.identity.botName, connectedAt, ...this.lastError() });
      this.deps.onConnected?.(connection.identity);
      this.deps.log("connected");
      const end = await connection.closed;
      this.connection = null;
      if (signal.aborted) return;
      if (end.error?.kind === "auth") {
        this.fail(end.error.message, "stopped");
        return;
      }
      if (end.error && rateLimitExceedsMaximum(end.error)) {
        this.fail(rateLimitStopMessage(end.error), "stopped");
        return;
      }
      if (end.error) {
        retryAfterMs = rateLimitRetryDelay(end.error);
        this.deps.log(`connection ended: ${end.error.message}`);
        this.fail(end.error.message, "reconnecting");
      } else {
        this.deps.log("connection ended by the platform; reconnecting");
      }
      this.backoff.recordExit({ startedAt: connectedAt, unexpected: !end.planned });
      // A platform that ends connections at once must not turn planned reconnects into a busy loop.
      if (end.planned && this.now() - connectedAt < PLANNED_RECONNECT_FLOOR_MS) {
        try {
          await waitForRestartDelay(PLANNED_RECONNECT_FLOOR_MS, signal);
        } catch {
          return;
        }
      }
    }
  }
}

function asConnectorError(error: unknown): ChannelConnectorError {
  return error instanceof ChannelConnectorError ? error : new ChannelConnectorError("transient", "The connection failed.");
}

function rateLimitExceedsMaximum(error: ChannelConnectorError): boolean {
  return error.kind === "rateLimited" && typeof error.retryAfterMs === "number" && error.retryAfterMs > 60_000;
}

function rateLimitStopMessage(error: ChannelConnectorError): string {
  const requested = error.retryAfterMs;
  if (typeof requested === "number" && Number.isFinite(requested)) {
    return `The platform asked Orvlet to wait ${Math.ceil(requested / 1_000)} seconds before retrying. Reconnect after that wait.`;
  }
  return "The platform asked Orvlet to wait more than 60 seconds before retrying. Reconnect manually when ready.";
}

function rateLimitRetryDelay(error: ChannelConnectorError): number {
  if (error.kind !== "rateLimited") return 0;
  const requested = error.retryAfterMs;
  if (requested === undefined || !Number.isFinite(requested)) return 1_000;
  return Math.max(1_000, Math.round(requested));
}
