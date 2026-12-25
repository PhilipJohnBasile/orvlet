// The keeper process: the remote server that stays alive when the desktop disconnects and accepts the
// next client on a private unix socket (specs/ssh-remote-workspaces.md, "Keeping tasks running while
// disconnected"). It owns no RPC itself; `serveConnection` runs the normal server on each connection.
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { ensureKeeperSocketDir, pruneStaleKeeperSockets } from "./keeperSocketDir.js";
import { connect, createServer, type Server, type Socket } from "node:net";
import {
  KEEPER_DEFAULT_IDLE_EXIT_MS,
  KEEPER_DEFAULT_MAX_DETACHED_MS,
  KEEPER_FIRST_ATTACH_GRACE_MS,
  KEEPER_PROBE_INTERVAL_MS,
  KEEPER_STOP_MESSAGE_TYPE,
  keeperPaths,
  readLineFromStream,
  type KeeperHelloInfo,
} from "./keeperProtocol.js";

export interface KeeperHello {
  type: "orvlet-hello";
  version: string;
  platform: string;
  arch: string;
  pid: number;
  keeper: KeeperHelloInfo;
}

export interface KeeperServerOptions {
  runtimeRoot: string;
  key: string;
  version: string;
  log: (...args: unknown[]) => void;
  /** Runs the normal RPC server on an accepted, handshaken connection. */
  serveConnection: (socket: Socket, ack: Record<string, unknown>) => { stop(): Promise<void> };
  /** Disposes the services; called once when the keeper ends. */
  shutdown: () => Promise<void>;
  /** True while the keeper still runs tasks or terminals (a child process alive). */
  hasWork: () => Promise<boolean>;
  exit: (code: number) => void;
  idleExitMs?: number;
  maxDetachedMs?: number;
  probeIntervalMs?: number;
  now?: () => number;
  handshakeTimeoutMs?: number;
}

export interface KeeperServerHandle {
  readonly socketPath: string;
  stop(): Promise<void>;
}

async function socketIsLive(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = connect(path);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => resolve(false));
  });
}

export async function startKeeperServer(options: KeeperServerOptions): Promise<KeeperServerHandle | undefined> {
  const { log } = options;
  const now = options.now ?? Date.now;
  const paths = keeperPaths(options.runtimeRoot, options.key);
  await mkdir(paths.dir, { recursive: true, mode: 0o700 });
  await chmod(paths.dir, 0o700);
  if (paths.socketDir) {
    // The socket lives in a short private folder because the home path is too long (specs/ssh-remote-workspaces.md).
    await ensureKeeperSocketDir(paths.socketDir);
    const pruned = await pruneStaleKeeperSockets(paths.socketDir, paths.socket);
    if (pruned > 0) log(`removed ${pruned} stale keeper socket(s)`);
  }
  // A socket file with nobody behind it is stale; one with a keeper behind it means we lost a start race.
  if (await socketIsLive(paths.socket)) {
    log("another keeper already serves this key; exiting");
    return undefined;
  }
  await rm(paths.socket, { force: true });

  const startedAt = now();
  let peer: { socket: Socket; server?: { stop(): Promise<void> } } | undefined;
  let attachedBefore = false;
  let detachedAt: number | undefined = startedAt;
  let ending = false;
  let server: Server | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;

  const end = async (code: number): Promise<void> => {
    if (ending) return;
    ending = true;
    if (timer) clearInterval(timer);
    server?.close();
    const current = peer;
    peer = undefined;
    current?.socket.destroy();
    try {
      await current?.server?.stop();
    } catch (error) {
      log("peer stop failed", error);
    }
    await rm(paths.socket, { force: true });
    await rm(paths.meta, { force: true });
    try {
      await options.shutdown();
    } catch (error) {
      log("keeper shutdown cleanup failed", error);
    }
    log("keeper ended", { code });
    options.exit(code);
  };

  const replacePeer = async (): Promise<void> => {
    const previous = peer;
    peer = undefined;
    if (!previous) return;
    previous.socket.destroy();
    try {
      await previous.server?.stop();
    } catch (error) {
      log("previous peer stop failed", error);
    }
  };

  const onConnection = async (socket: Socket): Promise<void> => {
    socket.setNoDelay(true);
    socket.on("error", () => undefined);
    await replacePeer();
    if (ending) {
      socket.destroy();
      return;
    }
    const entry: NonNullable<typeof peer> = { socket };
    peer = entry;
    try {
      const hello: KeeperHello = {
        type: "orvlet-hello",
        version: options.version,
        platform: process.platform,
        arch: process.arch,
        pid: process.pid,
        keeper: {
          key: options.key,
          resumed: attachedBefore,
          startedAt,
          ...(attachedBefore && detachedAt !== undefined ? { detachedMs: Math.max(0, now() - detachedAt) } : {}),
        },
      };
      socket.write(`${JSON.stringify(hello)}\n`);
      const line = await readLineFromStream(socket, options.handshakeTimeoutMs ?? 10_000);
      const message = JSON.parse(line) as Record<string, unknown>;
      if (message.type === KEEPER_STOP_MESSAGE_TYPE) {
        log("stop requested by a client");
        socket.end();
        void end(0);
        return;
      }
      if (message.type !== "orvlet-hello-ack" || peer !== entry) {
        socket.destroy();
        return;
      }
      attachedBefore = true;
      detachedAt = undefined;
      entry.server = options.serveConnection(socket, message);
      // The handshake paused the socket so nothing was read without a listener; the server has
      // attached its own now.
      socket.resume();
      socket.once("close", () => {
        if (peer === entry) {
          peer = undefined;
          detachedAt = now();
          log("client detached; the server keeps running");
        }
        void entry.server?.stop().catch((error: unknown) => log("peer stop failed", error));
      });
    } catch (error) {
      log("handshake failed", error instanceof Error ? error.message : error);
      if (peer === entry) peer = undefined;
      socket.destroy();
    }
  };

  server = createServer((socket) => void onConnection(socket));
  await new Promise<void>((resolve, reject) => {
    server!.once("error", reject);
    server!.listen(paths.socket, () => resolve());
  });
  await chmod(paths.socket, 0o600);
  await writeFile(paths.meta, `${JSON.stringify({ key: options.key, pid: process.pid, version: options.version, startedAt })}\n`, { mode: 0o600 });
  log("keeper listening", { key: options.key });

  const idleExitMs = options.idleExitMs ?? KEEPER_DEFAULT_IDLE_EXIT_MS;
  const maxDetachedMs = options.maxDetachedMs ?? KEEPER_DEFAULT_MAX_DETACHED_MS;
  timer = setInterval(() => {
    if (ending || peer || detachedAt === undefined) return;
    const detachedFor = now() - detachedAt;
    if (detachedFor >= maxDetachedMs) {
      log("detached for too long; ending", { detachedFor });
      void end(0);
      return;
    }
    // A keeper nobody attached to yet is given time for its starter to connect.
    const idleLimit = attachedBefore ? idleExitMs : Math.max(idleExitMs, KEEPER_FIRST_ATTACH_GRACE_MS);
    if (detachedFor >= idleLimit) {
      void options
        .hasWork()
        .then((busy) => {
          if (!busy && !peer && !ending) {
            log("detached and idle; ending", { detachedFor });
            void end(0);
          }
        })
        .catch(() => undefined);
    }
  }, options.probeIntervalMs ?? KEEPER_PROBE_INTERVAL_MS);
  timer.unref();

  // A hangup of the launching SSH session must not end the keeper; a termination request does.
  process.on("SIGHUP", () => undefined);
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => void end(1));
  }
  return { socketPath: paths.socket, stop: () => end(0) };
}
