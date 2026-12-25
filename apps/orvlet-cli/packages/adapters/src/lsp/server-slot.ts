// One (workspace, server) slot: owns the current client, crash accounting and restart backoff.

import type { Logger } from "@orvlet/contracts";
import { LspClient, type SpawnProcess } from "./client.js";
import type { LspServerSpec } from "./config.js";
import type { LspSpawnSandboxPolicy } from "./launch.js";

const RESTART_WINDOW_MS = 10 * 60 * 1000;
const MAX_BACKOFF_MS = 8_000;

export class LspServerFailedError extends Error {
  override name = "LspServerFailedError";
}

export interface ServerSlotOptions {
  spec: LspServerSpec;
  workspaceKey: string;
  rootPath: string;
  commandPath: string;
  env: NodeJS.ProcessEnv;
  idleTimeoutMs: number;
  backoffBaseMs: number;
  logger?: Logger;
  spawnProcess?: SpawnProcess;
  resolveSandboxPolicy?: () => Promise<LspSpawnSandboxPolicy>;
  platform?: NodeJS.Platform;
  sandboxExecPath?: string;
}

export class ServerSlot {
  private client: LspClient | undefined;
  private readonly crashes: number[] = [];
  private readonly countedClients = new WeakSet<LspClient>();
  private failure: string | undefined;
  private nextStartAt = 0;
  private starting: Promise<LspClient> | undefined;

  constructor(readonly options: ServerSlotOptions) {}

  get spec(): LspServerSpec {
    return this.options.spec;
  }

  /** The client when it is running; never starts one. */
  get runningClient(): LspClient | undefined {
    return this.client?.running ? this.client : undefined;
  }

  /** Returns a started client, restarting after a crash within the backoff budget. */
  async ready(signal?: AbortSignal): Promise<LspClient> {
    if (this.failure) throw new LspServerFailedError(this.failure);
    if (this.client && !this.client.exited) {
      await this.client.start();
      return this.client;
    }
    this.starting ??= this.startClient(signal).finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  isIdle(now: number): boolean {
    return this.client?.running === true && now - this.client.lastUsedAt > this.options.idleTimeoutMs;
  }

  async stop(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    await client?.shutdown();
  }

  killNow(): void {
    this.client?.killNow();
  }

  private async startClient(signal?: AbortSignal): Promise<LspClient> {
    const delay = this.nextStartAt - Date.now();
    if (delay > 0) await sleep(delay, signal);
    if (this.failure) throw new LspServerFailedError(this.failure);
    const client = new LspClient({
      spec: this.options.spec,
      rootPath: this.options.rootPath,
      commandPath: this.options.commandPath,
      env: this.options.env,
      ...(this.options.logger ? { logger: this.options.logger } : {}),
      ...(this.options.spawnProcess ? { spawnProcess: this.options.spawnProcess } : {}),
      ...(this.options.resolveSandboxPolicy ? { resolveSandboxPolicy: this.options.resolveSandboxPolicy } : {}),
      ...(this.options.platform ? { platform: this.options.platform } : {}),
      ...(this.options.sandboxExecPath ? { sandboxExecPath: this.options.sandboxExecPath } : {}),
    });
    client.onExit((unexpected, message) => {
      if (unexpected) this.recordCrash(client, message);
    });
    this.client = client;
    try {
      await client.start();
      return client;
    } catch (error) {
      const message = client.lastExitMessage ?? (error instanceof Error ? error.message : String(error));
      this.recordCrash(client, message);
      client.killNow();
      throw new LspServerFailedError(message);
    }
  }

  private recordCrash(client: LspClient, message: string): void {
    if (this.countedClients.has(client)) return;
    this.countedClients.add(client);
    const now = Date.now();
    while (this.crashes.length > 0 && now - this.crashes[0]! > RESTART_WINDOW_MS) this.crashes.shift();
    if (this.crashes.length >= this.options.spec.maxRestarts) {
      this.failure = `stopped after ${this.crashes.length + 1} failures: ${message}`;
      return;
    }
    this.crashes.push(now);
    const backoff = Math.min(this.options.backoffBaseMs * 2 ** (this.crashes.length - 1), MAX_BACKOFF_MS);
    this.nextStartAt = now + backoff;
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolveSleep, reject) => {
    if (signal?.aborted) {
      reject(new Error("The operation was aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolveSleep();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("The operation was aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
