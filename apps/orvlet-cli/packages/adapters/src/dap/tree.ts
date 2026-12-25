// The root session and its children: creation, stop tracking, selection and teardown
// (specs/debugging.md "Ownership", "Lifetime and cleanup").

import type { DebugSandboxRequest, Logger } from "@orvlet/contracts";
import { isRecord } from "../lsp/jsonrpc.js";
import type { DapAdapterSpec } from "./adapters.js";
import { DapCancelledError, type DapConnection } from "./connection.js";
import { DapSession } from "./session.js";
import { substitutePort } from "./start-args.js";
import {
  connectTcp,
  reserveLoopbackPort,
  spawnAdapterProcess,
  stdioConnection,
  type AdapterProcess,
} from "./transport.js";

const CHILD_START_MS = 30_000;

export interface OpenRootOptions {
  adapter: DapAdapterSpec;
  startKind: "launch" | "attach";
  cwd: string;
  env: NodeJS.ProcessEnv;
  sandbox?: DebugSandboxRequest & { bubblewrapPath?: string };
  program?: string;
  /** Connect to an existing DAP server instead of spawning the adapter. */
  direct?: { host: string; port: number };
  deadline: number;
  signal?: AbortSignal;
}

export type TreeOutcome = "stopped" | "terminated" | "running";

export class SessionTree {
  private rootSession: DapSession | undefined;
  private readonly sessions = new Map<string, DapSession>();
  private nextId = 1;
  private activeId: string | undefined;
  private eventSeq = 0;
  private readonly waiters = new Set<() => void>();

  constructor(
    private readonly sendBreakpoints: (session: DapSession, deadline: number, signal?: AbortSignal) => Promise<void>,
    private readonly logger?: Logger,
  ) {}

  get root(): DapSession | undefined {
    return this.rootSession;
  }

  /** Increases on every stop or end anywhere in the tree. */
  get seq(): number {
    return this.eventSeq;
  }

  all(): DapSession[] {
    return [...this.sessions.values()];
  }

  /** The requested session, else the one that stopped last, else the root. */
  select(sessionId?: string): DapSession | undefined {
    if (sessionId !== undefined) return this.sessions.get(sessionId);
    const active = this.activeId === undefined ? undefined : this.sessions.get(this.activeId);
    return active ?? this.rootSession;
  }

  stoppedSession(): DapSession | undefined {
    const active = this.select();
    if (active?.state === "stopped") return active;
    return this.all().find((session) => session.state === "stopped");
  }

  async openRoot(options: OpenRootOptions): Promise<DapSession> {
    const { adapter } = options;
    let process: AdapterProcess | undefined;
    let connection: DapConnection;
    let socket;
    let port: number | undefined;
    try {
      if (options.direct) {
        ({ socket, connection } = await connectTcp({ ...options.direct, deadline: options.deadline, ...signalOf(options) }));
      } else if (adapter.transport === "tcp") {
        port = await reserveLoopbackPort();
        process = await spawnAdapterProcess({
          command: adapter.command,
          args: substitutePort(adapter.args, port),
          cwd: options.cwd,
          env: { ...options.env, ...adapter.env },
          ...(options.sandbox ? { sandbox: options.sandbox } : {}),
        });
        const spawned = process;
        spawned.drainStdout();
        ({ socket, connection } = await connectTcp({
          host: "127.0.0.1",
          port,
          deadline: options.deadline,
          ...signalOf(options),
          giveUp: () => (spawned.running ? undefined : `The debug adapter ${spawned.describeExit()}`),
        }));
      } else {
        process = await spawnAdapterProcess({
          command: adapter.command,
          args: adapter.args,
          cwd: options.cwd,
          env: { ...options.env, ...adapter.env },
          ...(options.sandbox ? { sandbox: options.sandbox } : {}),
        });
        connection = stdioConnection(process);
      }
    } catch (error) {
      await process?.kill();
      throw error;
    }
    const session = new DapSession(
      {
        id: String(this.nextId++),
        adapter,
        startKind: options.startKind,
        connection,
        ...(process ? { process } : {}),
        ...(socket ? { socket } : {}),
        ...(port === undefined ? {} : { port }),
        ...(options.program ? { program: options.program } : {}),
      },
      (target, kind) => this.onSignal(target, kind),
    );
    this.register(session);
    this.rootSession = session;
    this.activeId = session.id;
    return session;
  }

  /** Waits for the next stop or the end of the tree after `since`, until the deadline. */
  async waitForOutcome(since: number, deadline: number, signal?: AbortSignal): Promise<TreeOutcome> {
    for (;;) {
      if (this.eventSeq > since) {
        if (this.stoppedSession()) return "stopped";
        if (!this.rootSession?.live) return "terminated";
        since = this.eventSeq;
      }
      if (signal?.aborted) throw new DapCancelledError("Waiting for the program was cancelled");
      const remaining = deadline - Date.now();
      if (remaining <= 0) return "running";
      await this.nextEvent(remaining, signal);
    }
  }

  /** Terminates every session (children first) and forgets the tree. */
  async dispose(): Promise<void> {
    const sessions = this.all().reverse();
    this.sessions.clear();
    this.rootSession = undefined;
    this.activeId = undefined;
    for (const session of sessions) await session.close();
  }

  killNow(): void {
    for (const session of this.sessions.values()) session.killNow();
  }

  private register(session: DapSession): void {
    this.sessions.set(session.id, session);
    session.connection.onReverseRequest("startDebugging", (args) => this.startChild(session, args));
    session.connection.onReverseRequest("runInTerminal", () => {
      throw new Error("Orvlet runs programs in the debug console; runInTerminal is not supported");
    });
  }

  private async startChild(parent: DapSession, args: Record<string, unknown>): Promise<unknown> {
    const root = rootOf(parent);
    if (root.adapter.transport !== "tcp" || root.port === undefined) {
      throw new Error(`${root.adapter.name} runs over stdio and cannot start child debug sessions`);
    }
    const configuration = isRecord(args.configuration) ? args.configuration : {};
    const startKind = args.request === "attach" ? "attach" : "launch";
    const deadline = Date.now() + CHILD_START_MS;
    const { socket, connection } = await connectTcp({ host: "127.0.0.1", port: root.port, deadline });
    const child = new DapSession(
      {
        id: String(this.nextId++),
        adapter: root.adapter,
        startKind,
        connection,
        parent,
        socket,
        port: root.port,
        ...(typeof configuration.program === "string" ? { program: configuration.program } : {}),
      },
      (target, kind) => this.onSignal(target, kind),
    );
    parent.children.push(child);
    this.register(child);
    try {
      await child.start(configuration, this.sendBreakpoints, deadline);
    } catch (error) {
      this.logger?.warn("Child debug session failed to start", {
        event: "dap.child.start_failed",
        module: "adapters.dap",
        adapter: root.adapter.name,
        error: (error as Error).message,
      });
      await child.close();
      throw error;
    }
    return {};
  }

  private onSignal(session: DapSession, kind: "stopped" | "ended"): void {
    if (!this.sessions.has(session.id)) return;
    if (kind === "stopped") this.activeId = session.id;
    else if (this.activeId === session.id) this.activeId = this.stoppedSession()?.id ?? this.rootSession?.id;
    this.eventSeq += 1;
    for (const waiter of this.waiters) waiter();
    if (kind === "ended" && session === this.rootSession) {
      // The program ended: stop the adapters now; summaries and output stay readable.
      void this.closeEnded();
    } else if (kind === "ended" && session.parent) {
      void session.close();
    }
  }

  private async closeEnded(): Promise<void> {
    for (const session of this.all().reverse()) await session.close();
  }

  private nextEvent(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.waiters.delete(finish);
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      this.waiters.add(finish);
      signal?.addEventListener("abort", finish, { once: true });
    });
  }
}

function rootOf(session: DapSession): DapSession {
  let current = session;
  while (current.parent) current = current.parent;
  return current;
}

function signalOf(options: { signal?: AbortSignal }): { signal?: AbortSignal } {
  return options.signal ? { signal: options.signal } : {};
}
