/** Mosh setup primitives for Remote Files (specs/remote-files-mosh-v153-row-1255.md). */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { IPty, IPtyForkOptions } from "node-pty";
import type { ClientChannel, Client as SSHClient } from "ssh2";
import { hasControlCharacters } from "@orvlet/shared";

export const MOSH_SERVER_STARTUP_MAX_BYTES = 4 * 1024;
export const MOSH_SERVER_STARTUP_TIMEOUT_MS = 10_000;
const MOSH_KEY_PATTERN = /^[A-Za-z0-9+/]{22}$/u;

export interface MoshConnectRecord {
  port: number;
  key: string;
  /** The detached server's PID from its `[mosh-server detached, pid = N]` notice, when printed. */
  serverPid?: number;
}

const MOSH_SERVER_STDERR_MAX_BYTES = 1024;
const LOCALE_PATTERN = /^[A-Za-z0-9_.@-]{1,64}$/u;

/**
 * The UTF-8 locale both Mosh programs need ("mosh-server needs a UTF-8 native locale to run"): the
 * Host's own `LC_ALL`/`LC_CTYPE`/`LANG` when it names UTF-8, else `en_US.UTF-8`. A non-interactive
 * SSH command and a GUI app usually have no locale at all.
 */
export function moshLocale(env: NodeJS.ProcessEnv = process.env): string {
  for (const name of ["LC_ALL", "LC_CTYPE", "LANG"] as const) {
    const value = env[name]?.trim();
    if (value && LOCALE_PATTERN.test(value) && /utf-?8/iu.test(value)) return value;
  }
  return "en_US.UTF-8";
}

/** A short, single-line excerpt of mosh-server's own explanation for a failed start. */
function stderrExcerpt(stderr: Buffer): string {
  const text = stderr
    .toString("utf8")
    .split(/\r?\n/u)
    // oxlint-disable-next-line eslint(no-control-regex)
    .map((line) => line.replace(/[\u0000-\u001f\u007f]/gu, " ").trim())
    .filter((line) => line.length > 0 && !line.startsWith("MOSH CONNECT"))
    .join(" ")
    .slice(0, 300);
  return text ? `: ${text}` : ".";
}

export interface MoshAddressRecord {
  address: string;
  family: number;
}

/** Resolves the direct UDP target, preferring IPv4 like the Mosh client wrapper. */
export async function resolveMoshAddress(
  host: string,
  resolve: (hostname: string) => Promise<readonly MoshAddressRecord[]> = async (hostname) => lookup(hostname, { all: true, verbatim: true }),
): Promise<string> {
  const normalized = host.trim();
  if (!normalized || hasControlCharacters(normalized)) throw new Error("The Mosh server address is invalid.");
  if (isIP(normalized)) return normalized;
  let addresses: readonly MoshAddressRecord[];
  try {
    addresses = await resolve(normalized);
  } catch {
    throw new Error("The Mosh server address could not be resolved for a direct UDP connection.");
  }
  const selected = addresses.find((item) => item.family === 4) ?? addresses.find((item) => item.family === 6);
  if (!selected || !isIP(selected.address)) throw new Error("The Mosh server address could not be resolved for a direct UDP connection.");
  return selected.address;
}

/** Parses the single bounded bootstrap record emitted by `mosh-server new`. */
export function parseMoshConnectRecord(output: string): MoshConnectRecord {
  if (Buffer.byteLength(output, "utf8") > MOSH_SERVER_STARTUP_MAX_BYTES) {
    throw new Error("The Mosh server startup response exceeded 4 KiB.");
  }
  const records = output
    .split(/\r?\n/u)
    .filter((line) => line.startsWith("MOSH CONNECT "));
  if (records.length !== 1) throw new Error("The Mosh server did not return one valid connect record.");
  const match = /^MOSH CONNECT ([0-9]{1,5}) ([A-Za-z0-9+/]{22})$/u.exec(records[0]!);
  if (!match) throw new Error("The Mosh server returned an invalid connect record.");
  const port = Number(match[1]);
  const key = match[2]!;
  const keyBytes = Buffer.from(key, "base64");
  if (
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65_535 ||
    keyBytes.byteLength !== 16 ||
    keyBytes.toString("base64").replace(/=+$/u, "") !== key
  ) {
    throw new Error("The Mosh server returned an invalid connect record.");
  }
  return { port, key };
}

/** Starts mosh-server through the already authenticated SSH connection and bounds its disclosure. */
export function openMoshServer(
  client: SSHClient,
  command: string,
  bounds: { timeoutMs?: number; maxBytes?: number; signal?: AbortSignal } = {},
): Promise<MoshConnectRecord> {
  const timeoutMs = Math.max(1, Math.min(MOSH_SERVER_STARTUP_TIMEOUT_MS, bounds.timeoutMs ?? MOSH_SERVER_STARTUP_TIMEOUT_MS));
  const maxBytes = Math.max(1, Math.min(MOSH_SERVER_STARTUP_MAX_BYTES, bounds.maxBytes ?? MOSH_SERVER_STARTUP_MAX_BYTES));
  return new Promise((resolve, reject) => {
    if (bounds.signal?.aborted) {
      reject(new Error("Starting the Mosh server was cancelled."));
      return;
    }
    let channel: ClientChannel | null = null;
    let output = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    let exitCode: number | null = null;
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      bounds.signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else {
        try {
          const record = parseMoshConnectRecord(output.toString("utf8"));
          const pid = /\[mosh-server detached, pid = ([0-9]{1,10})\]/u.exec(stderr.toString("utf8"))?.[1];
          resolve(pid ? { ...record, serverPid: Number(pid) } : record);
        } catch (parseError) {
          reject(new Error(`${(parseError as Error).message.replace(/\.$/u, "")}${stderrExcerpt(stderr)}`));
        }
      }
    };
    const onAbort = () => {
      finish(new Error("Starting the Mosh server was cancelled."));
      channel?.close();
    };
    const timer = setTimeout(() => {
      finish(new Error("Starting the Mosh server timed out."));
      channel?.close();
    }, timeoutMs);
    bounds.signal?.addEventListener("abort", onAbort, { once: true });
    client.exec(command, (error, opened) => {
      if (error) {
        finish(new Error("Could not start the Mosh server over the SSH connection."));
        return;
      }
      channel = opened;
      channel.on("data", (chunk: Buffer) => {
        if (settled) return;
        if (output.byteLength + chunk.byteLength > maxBytes) {
          finish(new Error("The Mosh server startup response exceeded 4 KiB."));
          channel?.close();
          return;
        }
        output = Buffer.concat([output, chunk]);
      });
      channel.stderr.on("data", (chunk: Buffer) => {
        if (stderr.byteLength < MOSH_SERVER_STDERR_MAX_BYTES) stderr = Buffer.concat([stderr, chunk]).subarray(0, MOSH_SERVER_STDERR_MAX_BYTES);
      });
      channel.on("exit", (code: number | null) => {
        exitCode = code;
      });
      channel.on("error", () => finish(new Error("The Mosh server did not start over the SSH connection.")));
      channel.on("close", () => {
        if (exitCode !== null && exitCode !== 0) {
          finish(new Error(`The Mosh server exited before returning its connect record${stderrExcerpt(stderr)}`));
        } else {
          finish();
        }
      });
    });
  });
}

export type MoshPtySpawner = (file: string, args: string[], options: IPtyForkOptions) => IPty;

export interface MoshClientPtyOptions {
  clientPath: string;
  host: string;
  port: number;
  key: string;
  cols: number;
  rows: number;
  /** A UTF-8 locale for the client (`moshLocale()` when omitted). */
  locale?: string;
}

/** Starts the Mosh protocol client in an isolated PTY; the key is never placed in argv. */
export function spawnMoshClientPty(options: MoshClientPtyOptions, spawn: MoshPtySpawner): IPty {
  if (!options.clientPath.startsWith("/") || hasControlCharacters(options.clientPath)) {
    throw new Error("The local Mosh client path is invalid.");
  }
  if (!options.host || hasControlCharacters(options.host)) throw new Error("The Mosh server address is invalid.");
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65_535) throw new Error("The Mosh server port is invalid.");
  if (!MOSH_KEY_PATTERN.test(options.key) || Buffer.from(options.key, "base64").byteLength !== 16) {
    throw new Error("The Mosh session key is invalid.");
  }
  const locale = options.locale ?? moshLocale();
  if (!LOCALE_PATTERN.test(locale)) throw new Error("The Mosh locale is invalid.");
  const env: NodeJS.ProcessEnv = {
    MOSH_KEY: options.key,
    TERM: "xterm-256color",
    LC_ALL: locale,
  };
  return spawn(options.clientPath, [options.host, String(options.port)], {
    name: "xterm-256color",
    cols: Math.max(10, Math.min(1000, Math.floor(options.cols) || 80)),
    rows: Math.max(2, Math.min(500, Math.floor(options.rows) || 24)),
    env,
  });
}

/**
 * Ends the detached server on close: its PID is reused only if it still names a mosh-server process,
 * so an exited server's recycled PID is never signalled.
 */
export function moshServerStopCommand(pid: number): string {
  if (!Number.isInteger(pid) || pid < 2) throw new Error("The Mosh server PID is invalid.");
  return `c=$(ps -p ${pid} -o comm= 2>/dev/null); case "$c" in *mosh-server*) kill -TERM ${pid} 2>/dev/null;; esac; true`;
}

/** Loads node-pty only for an explicitly requested Mosh shell. */
export async function spawnMoshClient(options: MoshClientPtyOptions): Promise<IPty> {
  const { spawn } = await import("node-pty");
  return spawnMoshClientPty(options, spawn);
}
