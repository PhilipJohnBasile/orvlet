// The remote keeper (specs/ssh-remote-workspaces.md, "Keeping tasks running while disconnected"):
// paths and the small line protocol shared by the keeper process and the attach bridge.
import { createHash } from "node:crypto";
import { join } from "node:path";

export const KEEPER_KEY_PATTERN = /^[a-f0-9]{16,64}$/u;
/** Longest unix socket path both macOS (104) and Linux (108) accept, with margin. */
export const KEEPER_MAX_SOCKET_PATH = 100;
export const KEEPER_STOP_MESSAGE_TYPE = "orvlet-keeper-stop";
export const KEEPER_DEFAULT_IDLE_EXIT_MS = 15 * 60_000;
export const KEEPER_DEFAULT_MAX_DETACHED_MS = 12 * 60 * 60_000;
export const KEEPER_PROBE_INTERVAL_MS = 30_000;
/** A keeper nobody attached to yet waits at least this long before its idle limit applies. */
export const KEEPER_FIRST_ATTACH_GRACE_MS = 60_000;

/** What the keeper adds to its hello line: whether the client rejoined a process that kept running. */
export interface KeeperHelloInfo {
  key: string;
  /** True when an earlier client attached to this process before. */
  resumed: boolean;
  startedAt: number;
  /** How long the process ran without a client; absent for the first attach. */
  detachedMs?: number;
}

export function parseKeeperKey(value: string | undefined): string | undefined {
  const key = value?.trim();
  return key && KEEPER_KEY_PATTERN.test(key) ? key : undefined;
}

/** A stable per-installation, per-workspace key: sha256 of the installation id and workspace identity. */
export function deriveKeeperKey(installationId: string, workspaceIdentity: string): string {
  return createHash("sha256").update(`orvlet-keeper-v1\0${installationId}\0${workspaceIdentity}`).digest("hex").slice(0, 32);
}

/** Where a unix socket may live: `$XDG_RUNTIME_DIR` when it is absolute and short, otherwise `/tmp` (never TMPDIR, which can be long). */
function shortSocketBase(env: NodeJS.ProcessEnv): { base: string; perUserName: string } {
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  const xdg = env.XDG_RUNTIME_DIR?.trim();
  if (xdg && xdg.startsWith("/") && join(xdg, "orvlet", `${"0".repeat(24)}.sock`).length <= KEEPER_MAX_SOCKET_PATH) {
    return { base: xdg, perUserName: "orvlet" };
  }
  return { base: "/tmp", perUserName: `orvlet-${uid}` };
}

/**
 * Paths of one keeper. The folder, metadata and log stay under the runtime root. The socket stays there too while its path
 * fits a unix socket (existing keepers keep their address); a longer home gets a short private socket path instead,
 * `<XDG_RUNTIME_DIR or /tmp>/orvlet-<uid>/<hash>.sock`, with `socketDir` set so the owner can create and verify it
 * (`ensureKeeperSocketDir`). The hash covers the runtime root and the key, so two homes never share a socket.
 */
export function keeperPaths(runtimeRoot: string, key: string, env: NodeJS.ProcessEnv = process.env) {
  const dir = join(runtimeRoot, "keeper");
  const inline = join(dir, `${key}.sock`);
  let socket = inline;
  let socketDir: string | undefined;
  if (inline.length > KEEPER_MAX_SOCKET_PATH) {
    const { base, perUserName } = shortSocketBase(env);
    socketDir = join(base, perUserName);
    const name = createHash("sha256").update(`orvlet-keeper-socket-v1\0${runtimeRoot}\0${key}`).digest("hex").slice(0, 24);
    socket = join(socketDir, `${name}.sock`);
    if (socket.length > KEEPER_MAX_SOCKET_PATH) throw new Error("No short folder is available for the keeper socket.");
  }
  return { dir, socket, ...(socketDir ? { socketDir } : {}), meta: join(dir, `${key}.json`), log: join(dir, `${key}.log`) };
}

/** Reads the first line of a stream without consuming what follows; the rest is pushed back. */
export function readLineFromStream(
  stream: NodeJS.ReadableStream & { unshift(chunk: Buffer): void },
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const cleanup = () => {
      clearTimeout(timer);
      stream.removeListener("data", onData);
      stream.removeListener("close", onClose);
      stream.removeListener("error", onClose);
    };
    const onClose = () => {
      cleanup();
      reject(new Error("Connection closed before the handshake line"));
    };
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const newline = buffer.indexOf(0x0a);
      if (newline === -1) return;
      // Pause before the listener goes away: a flowing stream with no listener drops what it reads. The
      // consumer attaches its listener and resumes the stream.
      (stream as NodeJS.ReadableStream).pause();
      cleanup();
      const rest = buffer.subarray(newline + 1);
      if (rest.length > 0) stream.unshift(Buffer.from(rest));
      resolve(buffer.subarray(0, newline).toString("utf8").trim());
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`No handshake line within ${timeoutMs}ms`));
    }, timeoutMs);
    stream.on("data", onData);
    stream.on("close", onClose);
    stream.on("error", onClose);
  });
}
