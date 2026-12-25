// An ACP client over a child process's stdio (specs/headless-server.md): the child is `orvlet acp`
// on this Mac or on a runner (through `ssh`). It owns nothing about a turn; it only sends requests,
// hands notifications and the agent's requests (permission prompts) to its owner, and ends the child
// when closed. The child runs in its own process group behind the parent-death watchdog.
import { spawn, type ChildProcess } from "node:child_process";
import {
  attachParentDeathWatchdog,
  withParentDeathWatchdogStdio,
  wrapWithParentDeathWatchdog,
} from "@orvlet/shared/parent-death-watchdog";

export interface AcpCommand {
  file: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  cwd?: string;
}

type JsonRpcId = number | string;

export interface AcpAgentRequest {
  id: JsonRpcId;
  method: string;
  params: unknown;
}

export interface AcpProcessHandlers {
  onNotification(method: string, params: unknown): void;
  /** Answers a request from the agent (for example `session/request_permission`). */
  onRequest(request: AcpAgentRequest): Promise<unknown>;
  onExit?(code: number | null, signal: NodeJS.Signals | null): void;
  onStderr?(line: string): void;
}

export class AcpRequestError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "AcpRequestError";
  }
}

const MAX_LINE_BYTES = 16 * 1024 * 1024;

export class AcpProcess {
  private readonly child: ChildProcess;
  private nextId = 1;
  private buffer = "";
  private stderrBuffer = "";
  private exited = false;
  private readonly pending = new Map<JsonRpcId, { resolve(value: unknown): void; reject(error: Error): void }>();
  readonly exit: Promise<void>;

  constructor(command: AcpCommand, private readonly handlers: AcpProcessHandlers) {
    const wrapped = wrapWithParentDeathWatchdog(command.file, command.args);
    this.child = spawn(wrapped.file, wrapped.args, {
      env: command.env,
      ...(command.cwd ? { cwd: command.cwd } : {}),
      detached: true,
      stdio: withParentDeathWatchdogStdio(["pipe", "pipe", "pipe"]) as never,
    });
    attachParentDeathWatchdog(this.child);
    this.child.stdout!.setEncoding("utf8");
    this.child.stdout!.on("data", (chunk: string) => this.receive(chunk));
    this.child.stderr!.setEncoding("utf8");
    this.child.stderr!.on("data", (chunk: string) => this.receiveStderr(chunk));
    this.child.stdin!.on("error", () => undefined);
    this.exit = new Promise((resolve) => {
      const finish = (code: number | null, signal: NodeJS.Signals | null) => {
        if (this.exited) return;
        this.exited = true;
        const error = new AcpRequestError(-32603, "The agent process ended.");
        for (const waiter of this.pending.values()) waiter.reject(error);
        this.pending.clear();
        this.handlers.onExit?.(code, signal);
        resolve();
      };
      this.child.once("exit", finish);
      this.child.once("error", (error) => {
        this.handlers.onStderr?.(`Could not start the agent: ${error.message}`);
        finish(null, null);
      });
    });
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get running(): boolean {
    return !this.exited;
  }

  request<T = unknown>(method: string, params: unknown): Promise<T> {
    if (this.exited) return Promise.reject(new AcpRequestError(-32603, "The agent process ended."));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.exited) this.write({ jsonrpc: "2.0", method, params });
  }

  /** Ends stdin (the agent closes its sessions and exits), then signals the group if it lingers. */
  async close(timeoutMs = 15_000): Promise<void> {
    if (this.exited) return;
    this.child.stdin?.end();
    const timer = setTimeout(() => this.killGroup("SIGTERM"), timeoutMs);
    const hard = setTimeout(() => this.killGroup("SIGKILL"), timeoutMs + 3_000);
    await this.exit;
    clearTimeout(timer);
    clearTimeout(hard);
  }

  private killGroup(signal: NodeJS.Signals): void {
    if (this.exited || !this.child.pid) return;
    try {
      process.kill(-this.child.pid, signal);
    } catch {
      // Already gone.
    }
  }

  private write(message: unknown): void {
    this.child.stdin?.write(`${JSON.stringify(message)}\n`);
  }

  private receiveStderr(chunk: string): void {
    this.stderrBuffer += chunk;
    let index: number;
    while ((index = this.stderrBuffer.indexOf("\n")) >= 0) {
      const line = this.stderrBuffer.slice(0, index);
      this.stderrBuffer = this.stderrBuffer.slice(index + 1);
      if (line.trim()) this.handlers.onStderr?.(line);
    }
    if (this.stderrBuffer.length > 65_536) this.stderrBuffer = this.stderrBuffer.slice(-65_536);
  }

  private receive(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > MAX_LINE_BYTES) {
      this.handlers.onStderr?.("The agent sent a message larger than 16 MiB; the connection is closed.");
      this.buffer = "";
      this.killGroup("SIGTERM");
      return;
    }
    let index: number;
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(line) as Record<string, unknown>;
      } catch {
        this.handlers.onStderr?.("The agent wrote a line that is not JSON.");
        continue;
      }
      this.dispatch(message);
    }
  }

  private dispatch(message: Record<string, unknown>): void {
    const id = message.id as JsonRpcId | undefined;
    if (typeof message.method === "string") {
      if (id === undefined || id === null) {
        this.handlers.onNotification(message.method, message.params);
        return;
      }
      void this.handlers
        .onRequest({ id, method: message.method, params: message.params })
        .then(
          (result) => this.write({ jsonrpc: "2.0", id, result }),
          (error: unknown) =>
            this.write({
              jsonrpc: "2.0",
              id,
              error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
            }),
        );
      return;
    }
    if (id === undefined || id === null) return;
    const waiter = this.pending.get(id);
    if (!waiter) return;
    this.pending.delete(id);
    const error = message.error as { code?: number; message?: string; data?: unknown } | undefined;
    if (error) waiter.reject(new AcpRequestError(error.code ?? -32603, error.message ?? "Request failed", error.data));
    else waiter.resolve(message.result);
  }
}
