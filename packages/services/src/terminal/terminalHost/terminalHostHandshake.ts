/**
 * Version handshake of the terminal host (specs/persistent-terminals.md, "Version handshake"): the
 * error for a host of another protocol version and how the Local Host ends one safely, with its
 * token or, last, by pid after ownership checks.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile, readlink, realpath } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import {
  computeTerminalHostClientProof,
  computeTerminalHostServerProof,
  verifyTerminalHostProof,
} from "@orvlet/shared/windows-acl";
import {
  TERMINAL_HOST_ARGV_MARKER,
  TERMINAL_HOST_LEGACY_PROTOCOL_VERSION,
  TERMINAL_HOST_PROTOCOL_VERSION,
  createLineDecoder,
  ensurePrivateTerminalHostDir,
  resolveTerminalHostEndpoint,
  terminalHostPaths,
} from "./terminalHostProtocol.js";

const CONNECT_TIMEOUT_MS = 2_000;
/** How long an incompatible host gets to exit after it was asked (or signalled) to end. */
const TERMINATE_WAIT_MS = 4_000;

/**
 * A terminal host answered, but with another protocol version (specs/persistent-terminals.md,
 * "Version handshake"). `hostVersion` is null for a host that closed the hello without a reply
 * (the pre-handshake version 1, or a host that answers nothing).
 */
export class TerminalHostIncompatibleError extends Error {
  readonly hostVersion: number | null;
  readonly hostPid: number | null;
  constructor(hostVersion: number | null, hostPid: number | null) {
    super(
      hostVersion !== null && hostVersion > TERMINAL_HOST_PROTOCOL_VERSION
        ? "A newer version of Orvlet's background terminal process is running. End it in Settings → Terminal, or quit the newer Orvlet."
        : "A background terminal process from an older version of Orvlet is running.",
    );
    this.name = "TerminalHostIncompatibleError";
    this.hostVersion = hostVersion;
    this.hostPid = hostPid;
  }

  get newer(): boolean {
    return this.hostVersion !== null && this.hostVersion > TERMINAL_HOST_PROTOCOL_VERSION;
  }
}


export function openTerminalHostSocket(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("The terminal host did not answer."));
    }, CONNECT_TIMEOUT_MS);
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

/** One request/response exchange on a fresh authenticated socket; resolves with the replies seen before close. */
function exchange(
  dir: string,
  version: number,
  followUp: object,
  until: (message: Record<string, unknown>) => boolean,
): Promise<boolean> {
  return (async () => {
    const paths = terminalHostPaths(dir);
    await ensurePrivateTerminalHostDir(dir);
    const resolved = await resolveTerminalHostEndpoint(dir);
    const token = (await readFile(paths.token, "utf8")).trim();
    const socket = await openTerminalHostSocket(resolved.endpoint);
    socket.setEncoding("utf8");
    return await new Promise<boolean>((resolve) => {
      let done = false;
      let expectedServerProof: string | null = null;
      let sentFollowUp = false;
      const finish = (value: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        socket.destroy();
        resolve(value);
      };
      const timer = setTimeout(() => finish(false), CONNECT_TIMEOUT_MS);
      const decoder = createLineDecoder((raw) => {
        if (!raw || typeof raw !== "object") return;
        const msg = raw as Record<string, unknown>;
        if (msg.t === "challenge" && typeof msg.nonce === "string" && /^[a-f0-9]{32,128}$/u.test(msg.nonce)) {
          const clientNonce = randomBytes(32).toString("hex");
          const proof = computeTerminalHostClientProof(token, msg.nonce, clientNonce);
          expectedServerProof = computeTerminalHostServerProof(token, msg.nonce, clientNonce);
          socket.write(`${JSON.stringify({ t: "hello", v: version, clientNonce, proof })}\n`);
          return;
        }
        if (resolved.requireHmac && (msg.t === "ready" || msg.t === "incompatible") && !sentFollowUp) {
          if (
            !expectedServerProof ||
            typeof msg.serverProof !== "string" ||
            !verifyTerminalHostProof(expectedServerProof, msg.serverProof)
          ) {
            finish(false);
            return;
          }
          sentFollowUp = true;
          socket.write(`${JSON.stringify(followUp)}\n`);
          return;
        }
        if (until(msg)) finish(true);
      });
      socket.on("data", (chunk: string) => {
        if (!decoder.push(chunk)) finish(false);
      });
      socket.on("error", () => finish(false));
      socket.on("close", () => finish(false));
      if (!resolved.requireHmac) {
        socket.write(`${JSON.stringify({ t: "hello", v: version, token })}\n`);
        socket.write(`${JSON.stringify(followUp)}\n`);
        sentFollowUp = true;
      }
    });
  })().catch(() => false);
}

async function readHostPid(dir: string): Promise<number | null> {
  const text = await readFile(terminalHostPaths(dir).pid, "utf8").catch(() => "");
  const pid = Number(text.trim());
  return Number.isInteger(pid) && pid > 1 ? pid : null;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function run(command: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: 3_000 }, (error, stdout) => resolve(error ? null : stdout));
  });
}

/**
 * Whether `pid` is this folder's terminal host: a live process of this user, started with the
 * host's argv marker, whose working folder is this terminal host folder (hosts are started there).
 * Anything that cannot be confirmed is not signalled.
 */
async function isOwnTerminalHostProcess(pid: number, dir: string): Promise<boolean> {
  if (pid === process.pid || !processAlive(pid)) return false;
  const uid = typeof process.getuid === "function" ? process.getuid() : -1;
  const ps = await run("/bin/ps", ["-ww", "-o", "uid=,command=", "-p", String(pid)]);
  const match = ps?.trim().match(/^(\d+)\s+(.*)$/s);
  if (!match || Number(match[1]) !== uid) return false;
  if (!match[2]!.split(/\s+/).includes(TERMINAL_HOST_ARGV_MARKER)) return false;
  const cwd =
    process.platform === "linux"
      ? // Linux has the working folder in /proc; lsof is optional there and lives elsewhere.
        await readlink(`/proc/${pid}/cwd`).catch(() => null)
      : (await run("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"]))
          ?.split("\n")
          .find((line) => line.startsWith("n"))
          ?.slice(1);
  if (!cwd) return false;
  const [cwdReal, dirReal] = await Promise.all([realpath(cwd).catch(() => cwd), realpath(dir).catch(() => dir)]);
  return cwdReal === dirReal;
}

async function waitForExit(pid: number | null, dir: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pid !== null ? !processAlive(pid) : (await readHostPid(dir)) === null) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return pid !== null ? !processAlive(pid) : false;
}

/**
 * Ends a terminal host of another protocol version (specs/persistent-terminals.md, "Version
 * handshake"), in this order, stopping at the first that works:
 * 1. a host that knows the handshake: `terminate` after the `incompatible` reply (token-authenticated);
 * 2. a pre-handshake (version 1) host: its own `hello` and `killAll` (token-authenticated);
 * 3. by pid: SIGTERM (the host ends its shells and removes its files), then SIGKILL, only after the
 *    pid is confirmed to be this folder's terminal host (see isOwnTerminalHostProcess).
 * Throws when the host could not be ended; nothing else is signalled.
 */
export async function terminateIncompatibleTerminalHost(
  dir: string,
  incompatible: TerminalHostIncompatibleError,
): Promise<void> {
  const pid = incompatible.hostPid ?? (await readHostPid(dir));
  const gone = () => waitForExit(pid, dir, TERMINATE_WAIT_MS);
  if (incompatible.hostVersion !== null) {
    const asked = await exchange(
      dir,
      TERMINAL_HOST_PROTOCOL_VERSION,
      { t: "terminate" },
      (message) => message.t === "terminating",
    );
    if (asked && (await gone())) return;
  } else {
    const asked = await exchange(
      dir,
      TERMINAL_HOST_LEGACY_PROTOCOL_VERSION,
      { t: "killAll", rid: 1 },
      (message) => message.t === "killed",
    );
    if (asked && (await gone())) return;
  }
  if (pid !== null && (await isOwnTerminalHostProcess(pid, dir))) {
    process.kill(pid, "SIGTERM");
    if (await waitForExit(pid, dir, TERMINATE_WAIT_MS)) return;
    if (await isOwnTerminalHostProcess(pid, dir)) process.kill(pid, "SIGKILL");
    if (await waitForExit(pid, dir, 2_000)) return;
  }
  throw new Error(
    "The background terminal process from another version of Orvlet could not be ended. Quit it in Activity Monitor (a process started with --orvlet-terminal-host), then try again.",
  );
}
