/* eslint-disable max-lines -- The terminal host keeps its socket, session table and lifetime rules in one file so the ordering of shutdown steps stays visible. */
/**
 * The detached terminal host (specs/persistent-terminals.md): owns integrated terminal PTYs
 * that keep running after the window or Orvlet quits. One per user and Orvlet data folder.
 * It holds no task runtime, session content or credentials; handoff PTYs retain only non-secret
 * task and handoff identifiers, and terminal content is never logged.
 */
import { sanitizeTerminalTitle } from "@orvlet/shared/terminal-insertion";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { appendFileSync, statSync } from "node:fs";
import { chmod, open, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import type { IPty } from "node-pty";
import {
  scrubOsc7577TokenEnv,
  type Osc7577ResumePayload,
} from "@orvlet/shared/cli-and-ops/terminal-osc7577-and-notices";
import {
  buildWindowsTerminalHostPipePath,
  computeTerminalHostClientProof,
  computeTerminalHostServerProof,
  verifyTerminalHostProof,
} from "@orvlet/shared/windows-acl";
import { createPtyOutputCoalescer, type PtyOutputCoalescer } from "../ptyOutputCoalescer.js";
import {
  TERMINAL_HOST_DEFAULT_EMPTY_EXIT_MS,
  TERMINAL_HOST_DEFAULT_IDLE_MS,
  TERMINAL_HOST_DEFAULT_MAX_AGENT_SESSIONS,
  TERMINAL_HOST_DEFAULT_MAX_SESSIONS,
  TERMINAL_HOST_DETACHED_HANDOFF_CREATE,
  TERMINAL_HOST_HELLO_TIMEOUT_MS,
  TERMINAL_HOST_KILL_GRACE_MS,
  TERMINAL_HOST_PROTOCOL_VERSION,
  TERMINAL_HOST_SCROLLBACK_CHARS,
  createLineDecoder,
  encodeLine,
  ensurePrivateTerminalHostDir,
  parseTerminalHostRequest,
  resolveTerminalHostEndpoint,
  terminalHostPaths,
  type TerminalHostMessage,
  type TerminalHostPaths,
  type TerminalHostSessionInfo,
} from "./terminalHostProtocol.js";

type NodePtyModule = typeof import("node-pty");

const MAX_LOG_BYTES = 1024 * 1024;
const MAX_CONNECTION_BACKLOG_BYTES = 16 * 1024 * 1024;

export interface TerminalHostServerOptions {
  dir: string;
  idleMs?: number;
  emptyExitMs?: number;
  maxSessions?: number;
  /** Cap of agent program sessions (v3), counted apart from shells. */
  maxAgentSessions?: number;
  loadPty: () => Promise<NodePtyModule>;
  /** Called when the host decided to exit (after cleanup). Defaults to process.exit. */
  exit?: (code: number) => void;
  /** Handshake mode: `"hmac"` (default on Windows named pipes) requires mutual HMAC-SHA256 challenge-response. */
  authMode?: "token" | "hmac";
}

interface Connection {
  socket: Socket;
  authenticated: boolean;
  /** Sent a hello with the right token and another protocol version: only `terminate` is accepted. */
  incompatible: boolean;
  /** Per-connection random nonce sent in `challenge` when mutual HMAC auth is active. */
  challengeNonce?: string;
}

interface Session {
  info: Omit<TerminalHostSessionInfo, "attached" | "exited">;
  pty: IPty;
  pid: number;
  scrollback: string[];
  scrollbackChars: number;
  attachedTo: Connection | null;
  /** Read-only viewers (row 2696): same scrollback and live output, no input or resize. */
  observers: Set<Connection>;
  exited: { code: number } | null;
  killing: boolean;
  /** 2 ms / 64 KiB output coalescer (specs/terminal-runtime-upgrades.md). */
  coalescer: PtyOutputCoalescer;
  /** Latest accepted `OSC 7577` resume coordinates announced by the program (row 3401); kept in memory only. */
  resume?: Osc7577ResumePayload;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function listDescendants(rootPid: number): Promise<number[]> {
  return new Promise((resolve) => {
    execFile("/bin/ps", ["-A", "-o", "pid=,ppid="], { timeout: 3_000 }, (error, stdout) => {
      if (error) {
        resolve([]);
        return;
      }
      const children = new Map<number, number[]>();
      for (const line of stdout.split("\n")) {
        const [pidText, ppidText] = line.trim().split(/\s+/);
        const pid = Number(pidText);
        const ppid = Number(ppidText);
        if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
        const list = children.get(ppid) ?? [];
        list.push(pid);
        children.set(ppid, list);
      }
      const result: number[] = [];
      const stack = [...(children.get(rootPid) ?? [])];
      while (stack.length > 0) {
        const pid = stack.pop()!;
        result.push(pid);
        stack.push(...(children.get(pid) ?? []));
      }
      resolve(result);
    });
  });
}

function signal(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(pid, sig);
  } catch {
    // Already gone.
  }
}

function tokensMatch(expected: string, received: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(received, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Whether another host answers on the socket (used before replacing a pid file). */
function socketAnswers(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(socketPath);
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, 1_000);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

export interface RunningTerminalHost {
  paths: TerminalHostPaths;
  /** Ends every session and stops the host. */
  shutdown(reason: string): Promise<void>;
}

export async function runTerminalHostServer(
  options: TerminalHostServerOptions,
): Promise<RunningTerminalHost | null> {
  const paths = terminalHostPaths(options.dir);
  const idleMs = options.idleMs ?? TERMINAL_HOST_DEFAULT_IDLE_MS;
  const emptyExitMs = options.emptyExitMs ?? TERMINAL_HOST_DEFAULT_EMPTY_EXIT_MS;
  const maxSessions = options.maxSessions ?? TERMINAL_HOST_DEFAULT_MAX_SESSIONS;
  const maxAgentSessions = options.maxAgentSessions ?? TERMINAL_HOST_DEFAULT_MAX_AGENT_SESSIONS;
  const exit = options.exit ?? ((code: number) => process.exit(code));

  const log = (message: string) => {
    try {
      let size = 0;
      try {
        size = statSync(paths.log).size;
      } catch {
        size = 0;
      }
      if (size > MAX_LOG_BYTES) return;
      appendFileSync(paths.log, `${new Date().toISOString()} ${message}\n`, { mode: 0o600 });
    } catch {
      // Logging must never stop the host.
    }
  };

  const isWindows = process.platform === "win32";
  const requireHmac = isWindows || options.authMode === "hmac";
  await ensurePrivateTerminalHostDir(paths.dir, { hardenWindows: true });

  // Single instance: exclusive pid file; a live host that answers wins, a stale one is replaced.
  const claimPidFile = async (): Promise<boolean> => {
    try {
      const handle = await open(paths.pid, "wx", 0o600);
      await handle.writeFile(String(process.pid));
      await handle.close();
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      return false;
    }
  };
  if (!(await claimPidFile())) {
    const existingPid = Number((await readFile(paths.pid, "utf8").catch(() => "")).trim());
    const existingEndpoint = await resolveTerminalHostEndpoint(paths.dir)
      .then((resolved) => resolved.endpoint)
      .catch(() => (isWindows ? null : paths.socket));
    if (
      Number.isInteger(existingPid) &&
      existingPid > 0 &&
      processAlive(existingPid) &&
      existingEndpoint !== null &&
      (await socketAnswers(existingEndpoint))
    ) {
      log(`another host (pid ${existingPid}) is running; exiting`);
      exit(0);
      return null;
    }
    await rm(paths.pid, { force: true });
    if (!(await claimPidFile())) {
      log("could not claim the pid file; exiting");
      exit(0);
      return null;
    }
  }

  if (!isWindows) await rm(paths.socket, { force: true });
  await rm(paths.pipe, { force: true });
  await rm(paths.token, { force: true });
  const token = randomBytes(32).toString("hex");
  await writeFile(paths.token, token, { mode: 0o600, flag: "wx" });
  const listenEndpoint = isWindows ? buildWindowsTerminalHostPipePath() : paths.socket;
  if (isWindows) {
    await writeFile(paths.pipe, listenEndpoint, { mode: 0o600, flag: "wx" });
  }

  const nodePty = await options.loadPty();
  const sessions = new Map<string, Session>();
  const connections = new Set<Connection>();
  let lastClientSeenAt = Date.now();
  let shuttingDown = false;

  const send = (connection: Connection | null, message: TerminalHostMessage) => {
    if (!connection || connection.socket.destroyed) return;
    if (connection.socket.writableLength > MAX_CONNECTION_BACKLOG_BYTES) {
      log("client backlog too large; closing the connection");
      connection.socket.destroy();
      return;
    }
    connection.socket.write(encodeLine(message));
  };

  const sessionInfo = (session: Session): TerminalHostSessionInfo => ({
    ...session.info,
    attached: session.attachedTo !== null,
    exited: session.exited,
    pid: session.pid,
  });

  const appendScrollback = (session: Session, data: string) => {
    session.scrollback.push(data);
    session.scrollbackChars += data.length;
    while (
      session.scrollbackChars > TERMINAL_HOST_SCROLLBACK_CHARS &&
      session.scrollback.length > 1
    ) {
      session.scrollbackChars -= session.scrollback.shift()!.length;
    }
    if (session.scrollbackChars > TERMINAL_HOST_SCROLLBACK_CHARS) {
      const only = session.scrollback[0]!.slice(-TERMINAL_HOST_SCROLLBACK_CHARS);
      session.scrollback = [only];
      session.scrollbackChars = only.length;
    }
  };

  const endSession = async (session: Session): Promise<void> => {
    session.coalescer.dispose();
    if (session.exited || session.killing) return;
    session.killing = true;
    const descendants = await listDescendants(session.pid);
    try {
      session.pty.kill("SIGHUP");
    } catch {
      // Already exited.
    }
    signal(-session.pid, "SIGHUP");
    for (const pid of descendants) signal(pid, "SIGHUP");
    await new Promise((resolve) => setTimeout(resolve, TERMINAL_HOST_KILL_GRACE_MS));
    signal(-session.pid, "SIGKILL");
    for (const pid of descendants) {
      if (processAlive(pid)) signal(pid, "SIGKILL");
    }
    if (processAlive(session.pid)) signal(session.pid, "SIGKILL");
  };

  let server: Server | null = null;
  let idleTimer: NodeJS.Timeout | null = null;

  const cleanupFiles = async () => {
    if (!isWindows) await rm(paths.socket, { force: true }).catch(() => undefined);
    await rm(paths.pipe, { force: true }).catch(() => undefined);
    await rm(paths.token, { force: true }).catch(() => undefined);
    const pidText = await readFile(paths.pid, "utf8").catch(() => "");
    if (pidText.trim() === String(process.pid))
      await rm(paths.pid, { force: true }).catch(() => undefined);
  };

  const shutdown = async (reason: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`shutting down (${reason}); ending ${sessions.size} session(s)`);
    if (idleTimer) clearInterval(idleTimer);
    server?.close();
    await Promise.all([...sessions.values()].map((session) => endSession(session)));
    sessions.clear();
    for (const connection of connections) connection.socket.destroy();
    connections.clear();
    await cleanupFiles();
    exit(0);
  };

  // Only authenticated clients count as present: a connection that never sent the token must not
  // keep the host (and its shells) alive past the idle limit.
  const authenticatedCount = () =>
    [...connections].filter((connection) => connection.authenticated).length;

  const checkLifetime = () => {
    if (shuttingDown) return;
    if (authenticatedCount() > 0) {
      lastClientSeenAt = Date.now();
      return;
    }
    const idleFor = Date.now() - lastClientSeenAt;
    if (sessions.size === 0 && idleFor >= emptyExitMs) {
      void shutdown("no sessions and no clients");
      return;
    }
    if (idleFor >= idleMs) void shutdown("idle timeout");
  };

  const handleRequest = (connection: Connection, raw: unknown) => {
    const request = parseTerminalHostRequest(raw);
    if (!request) {
      log("invalid request; closing the connection");
      connection.socket.destroy();
      return;
    }
    if (connection.incompatible) {
      // specs/persistent-terminals.md, "Version handshake": a client of another version that holds
      // the token may only end this host.
      if (request.t !== "terminate") {
        connection.socket.destroy();
        return;
      }
      log("ending at the request of a client of another protocol version");
      send(connection, { t: "terminating" });
      void shutdown("terminate (other protocol version)");
      return;
    }
    if (!connection.authenticated) {
      if (request.t !== "hello") {
        log("rejected a connection without a valid hello");
        connection.socket.destroy();
        return;
      }
      let serverProof: string | undefined;
      if (requireHmac) {
        if (!("proof" in request) || !connection.challengeNonce) {
          log("rejected a connection that did not answer the HMAC challenge");
          connection.socket.destroy();
          return;
        }
        const expected = computeTerminalHostClientProof(
          token,
          connection.challengeNonce,
          request.clientNonce,
        );
        if (!verifyTerminalHostProof(expected, request.proof)) {
          log("rejected a connection with an invalid HMAC proof");
          connection.socket.destroy();
          return;
        }
        serverProof = computeTerminalHostServerProof(
          token,
          connection.challengeNonce,
          request.clientNonce,
        );
      } else if ("token" in request) {
        if (!tokensMatch(token, request.token)) {
          log("rejected a connection without a valid hello");
          connection.socket.destroy();
          return;
        }
      } else {
        log("rejected an unexpected HMAC hello on a token-only socket");
        connection.socket.destroy();
        return;
      }
      if (request.v !== TERMINAL_HOST_PROTOCOL_VERSION) {
        log(`a client of protocol version ${request.v} connected; answering incompatible`);
        connection.incompatible = true;
        send(connection, {
          t: "incompatible",
          v: TERMINAL_HOST_PROTOCOL_VERSION,
          pid: process.pid,
          ...(serverProof ? { serverProof } : {}),
        });
        return;
      }
      connection.authenticated = true;
      lastClientSeenAt = Date.now();
      send(connection, {
        t: "ready",
        pid: process.pid,
        maxSessions,
        v: TERMINAL_HOST_PROTOCOL_VERSION,
        capabilities: [TERMINAL_HOST_DETACHED_HANDOFF_CREATE],
        ...(serverProof ? { serverProof } : {}),
      });
      return;
    }
    lastClientSeenAt = Date.now();
    switch (request.t) {
      case "hello":
        return;
      case "terminate":
        send(connection, { t: "terminating" });
        void shutdown("terminate");
        return;
      case "create":
      case "createHandoff": {
        const program = request.t === "create" && request.args !== undefined;
        const sameKind = [...sessions.values()].filter(
          (entry) => (entry.info.agentId !== undefined) === program,
        ).length;
        if (program ? sameKind >= maxAgentSessions : sameKind >= maxSessions) {
          send(connection, {
            t: "error",
            rid: request.rid,
            message: program
              ? `Too many background agents (${maxAgentSessions}). Close some agent terminals first.`
              : `Too many background terminals (${maxSessions}). Close some terminals first.`,
          });
          return;
        }
        let pty: IPty;
        const sanitizedEnv: Record<string, string> = {};
        for (const [envKey, envValue] of Object.entries(scrubOsc7577TokenEnv(request.env))) {
          if (envValue !== undefined) sanitizedEnv[envKey] = envValue;
        }
        try {
          pty = nodePty.spawn(request.shell, request.args ?? [], {
            name: "xterm-256color",
            cols: request.cols,
            rows: request.rows,
            cwd: request.cwd,
            env: sanitizedEnv,
            encoding: "utf8",
          });
        } catch (error) {
          send(connection, {
            t: "error",
            rid: request.rid,
            message: `Failed to start ${program ? "the program" : "the shell"}: ${error instanceof Error ? error.message : String(error)}`,
          });
          return;
        }
        const id = randomUUID();
        const session: Session = {
          info: {
            id,
            workspaceKey: request.workspaceKey,
            cwd: request.cwd,
            shell: request.shell,
            createdAt: Date.now(),
            ...(program && request.t === "create"
              ? { agentId: request.agentId ?? "", label: request.label ?? sanitizeTerminalTitle(request.shell) }
              : {}),
            ...(request.t === "createHandoff" ? { handoff: request.handoff } : {}),
          },
          pty,
          pid: pty.pid,
          scrollback: [],
          scrollbackChars: 0,
          attachedTo: connection,
          observers: new Set(),
          exited: null,
          killing: false,
          coalescer: undefined as unknown as PtyOutputCoalescer,
        };
        session.coalescer = createPtyOutputCoalescer({
          // Row 3401: the interceptor strips OSC 7577 sequences before scrollback and viewers; only the accepted
          // coordinates (never a token) and the reject reason code are kept or logged.
          onOsc7577Resume: (payload) => {
            session.resume = payload;
            log(`session ${id} announced resume coordinates (profile ${payload.profile})`);
            send(session.attachedTo, { t: "osc7577Resume", id, payload });
            for (const observer of session.observers) {
              send(observer, { t: "osc7577Resume", id, payload });
            }
          },
          onOsc7577Malformed: (reason) => {
            log(`session ${id} dropped a malformed OSC 7577 sequence (${reason})`);
          },
          onFlush: (chunk) => {
            appendScrollback(session, chunk);
            send(session.attachedTo, { t: "data", id, data: chunk });
            for (const observer of session.observers) send(observer, { t: "data", id, data: chunk });
          },
        });
        sessions.set(id, session);
        pty.onData((data) => {
          session.coalescer.push(data);
        });
        pty.onExit(({ exitCode }) => {
          // Flush any pending coalesced bytes before reporting exit so tail output is never lost.
          session.coalescer.dispose();
          session.exited = { code: exitCode };
          log(`session ${id} exited with ${exitCode}`);
          if (session.attachedTo || session.killing) {
            send(session.attachedTo, { t: "exit", id, code: exitCode });
            for (const observer of session.observers) send(observer, { t: "exit", id, code: exitCode });
            sessions.delete(id);
          }
        });
        log(`session ${id} started (pid ${pty.pid})`);
        send(connection, { t: "created", rid: request.rid, id, pid: pty.pid });
        return;
      }
      case "list":
        send(connection, {
          t: "sessions",
          rid: request.rid,
          sessions: [...sessions.values()].map(sessionInfo),
        });
        return;
      case "attach": {
        const session = sessions.get(request.id);
        if (!session) {
          send(connection, {
            t: "error",
            rid: request.rid,
            message: "This terminal no longer exists.",
          });
          return;
        }
        if (request.observe === true) {
          // Flush pending coalesced bytes into scrollback before adding the observer so replay never duplicates them.
          session.coalescer.flushNow();
          // A read-only viewer: it sees the same scrollback and live output, and never owns the terminal.
          if (session.attachedTo !== connection) session.observers.add(connection);
          send(connection, {
            t: "attached",
            rid: request.rid,
            id: session.info.id,
            scrollback: session.scrollback.join(""),
            exited: session.exited,
          });
          if (session.resume) {
            send(connection, { t: "osc7577Resume", id: session.info.id, payload: session.resume });
          }
          return;
        }
        if (
          session.attachedTo &&
          session.attachedTo !== connection &&
          !session.attachedTo.socket.destroyed
        ) {
          send(connection, {
            t: "error",
            rid: request.rid,
            message: "This terminal is open in another window.",
          });
          return;
        }
        session.coalescer.flushNow();
        session.attachedTo = connection;
        send(connection, {
          t: "attached",
          rid: request.rid,
          id: session.info.id,
          scrollback: session.scrollback.join(""),
          exited: session.exited,
        });
        if (session.resume) {
          send(connection, { t: "osc7577Resume", id: session.info.id, payload: session.resume });
        }
        // An exited session has now shown how it ended; it is forgotten.
        if (session.exited) sessions.delete(session.info.id);
        return;
      }
      case "rename": {
        const session = sessions.get(request.id);
        if (!session) {
          send(connection, { t: "error", rid: request.rid, message: "This terminal no longer exists." });
          return;
        }
        // Row 2696: the host keeps the user's name, so a reattach in any window (or after a restart) shows it.
        const label = request.label?.trim();
        if (label) session.info.label = label.slice(0, 200);
        else delete session.info.label;
        send(connection, {
          t: "renamed",
          rid: request.rid,
          ...(session.info.label ? { label: session.info.label } : {}),
        });
        return;
      }
      case "detach": {
        const session = sessions.get(request.id);
        if (session?.attachedTo === connection) session.attachedTo = null;
        session?.observers.delete(connection);
        return;
      }
      case "input": {
        const session = sessions.get(request.id);
        if (session?.attachedTo === connection && !session.exited) session.pty.write(request.data);
        return;
      }
      case "resize": {
        const session = sessions.get(request.id);
        if (session?.attachedTo === connection && !session.exited) {
          try {
            session.pty.resize(request.cols, request.rows);
          } catch {
            // The PTY may be closing.
          }
        }
        return;
      }
      case "kill": {
        const session = sessions.get(request.id);
        if (!session) {
          send(connection, { t: "killed", rid: request.rid });
          return;
        }
        if (session.exited) {
          sessions.delete(request.id);
          send(connection, { t: "killed", rid: request.rid });
          return;
        }
        void endSession(session).then(() => {
          sessions.delete(request.id);
          send(connection, { t: "killed", rid: request.rid });
        });
        return;
      }
      case "killAll":
        send(connection, { t: "killed", rid: request.rid });
        void shutdown("killAll");
        return;
    }
  };

  server = createServer((socket) => {
    const connection: Connection = {
      socket,
      authenticated: false,
      incompatible: false,
      ...(requireHmac ? { challengeNonce: randomBytes(32).toString("hex") } : {}),
    };
    connections.add(connection);
    socket.setEncoding("utf8");
    const helloTimer = setTimeout(() => {
      if (!connection.authenticated) socket.destroy();
    }, TERMINAL_HOST_HELLO_TIMEOUT_MS);
    const decoder = createLineDecoder((message) => handleRequest(connection, message));
    socket.on("data", (chunk: string) => {
      if (!decoder.push(chunk)) socket.destroy();
    });
    socket.on("error", () => undefined);
    socket.on("close", () => {
      clearTimeout(helloTimer);
      connections.delete(connection);
      if (connection.authenticated) lastClientSeenAt = Date.now();
      for (const session of sessions.values()) {
        if (session.attachedTo === connection) session.attachedTo = null;
        session.observers.delete(connection);
      }
    });
    if (connection.challengeNonce) {
      send(connection, { t: "challenge", nonce: connection.challengeNonce });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server!.once("error", reject);
    server!.listen(listenEndpoint, () => resolve());
  });
  if (!isWindows) await chmod(paths.socket, 0o600);
  log(`listening (pid ${process.pid}, max ${maxSessions} sessions)`);

  const checkEveryMs = Math.max(
    100,
    Math.min(60_000, Math.floor(Math.min(idleMs, emptyExitMs) / 4)),
  );
  idleTimer = setInterval(checkLifetime, checkEveryMs);

  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(sig, () => void shutdown(sig));
  }

  return { paths, shutdown };
}
