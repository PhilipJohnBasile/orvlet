/**
 * Loopback-only SOCKS5 parser/handshake and local OS UID ownership verification
 * (Linux `/proc/net/tcp*` and macOS `/usr/sbin/lsof`) for LoopbackTunnelManager
 * (specs/preview-loopback-tunnel.md).
 */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import type { Socket } from "node:net";
import { promisify } from "node:util";
import { isLoopbackHostname, isValidTunnelPort } from "@orvlet/shared/preview-tunnel";

const execFileAsync = promisify(execFile);
const MACOS_LSOF_BINARY = "/usr/sbin/lsof";
const MACOS_LSOF_TIMEOUT_MS = 2_000;

export const SOCKS_REPLY_SUCCEEDED = 0x00;
export const SOCKS_REPLY_FAILURE = 0x01;
export const SOCKS_REPLY_NOT_ALLOWED = 0x02;
export const SOCKS_REPLY_COMMAND_NOT_SUPPORTED = 0x07;
export const SOCKS_REPLY_ADDRESS_NOT_SUPPORTED = 0x08;

const LINUX_TCP_TABLES = ["/proc/net/tcp", "/proc/net/tcp6"] as const;

export type SocksConnectResult = { ok: true; port: number } | { ok: false; replyCode: number };

export function socksReplyBuffer(code: number): Buffer {
  return Buffer.from([0x05, code, 0x00, 0x01, 0, 0, 0, 0, 0, 0]);
}

function isLoopbackIpv4Bytes(bytes: Buffer): boolean {
  return bytes.length === 4 && bytes[0] === 127;
}

function isLoopbackIpv6Bytes(bytes: Buffer): boolean {
  if (bytes.length !== 16) return false;
  for (let index = 0; index < 15; index += 1) {
    if (bytes[index] !== 0) return false;
  }
  return bytes[15] === 1;
}

/** Parses a SOCKS5 `CONNECT` request buffer; returns `undefined` until the full frame arrives. */
export function parseSocks5Connect(data: Buffer): SocksConnectResult | undefined {
  if (data.length < 5) return undefined;
  const addressType = data[3];
  const hostLength =
    addressType === 1 ? 4 : addressType === 4 ? 16 : addressType === 3 ? 1 + data[4]! : -1;
  if (hostLength < 0) return { ok: false, replyCode: SOCKS_REPLY_ADDRESS_NOT_SUPPORTED };
  if (data.length < 4 + hostLength + 2) return undefined;
  if (data[0] !== 0x05 || data[1] !== 0x01) {
    return { ok: false, replyCode: SOCKS_REPLY_COMMAND_NOT_SUPPORTED };
  }
  const hostBytes = data.subarray(4, 4 + hostLength);
  const loopback =
    addressType === 1
      ? isLoopbackIpv4Bytes(hostBytes)
      : addressType === 4
        ? isLoopbackIpv6Bytes(hostBytes)
        : isLoopbackHostname(hostBytes.subarray(1).toString("latin1"));
  if (!loopback) return { ok: false, replyCode: SOCKS_REPLY_NOT_ALLOWED };
  const port = data.readUInt16BE(4 + hostLength);
  return isValidTunnelPort(port) ? { ok: true, port } : { ok: false, replyCode: SOCKS_REPLY_NOT_ALLOWED };
}

export function readSocks5Handshake(socket: Socket, timeoutMs: number): Promise<SocksConnectResult | null> {
  return new Promise((resolve) => {
    let received: Buffer = Buffer.alloc(0);
    let greeted = false;
    let settled = false;

    const finish = (result: SocksConnectResult | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("close", onClose);
      socket.off("error", onClose);
      resolve(result);
    };

    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();
    const onClose = () => finish(null);

    const onData = (chunk: Buffer) => {
      received = received.length === 0 ? chunk : Buffer.concat([received, chunk]);
      if (received.length > 512) {
        finish(null);
        return;
      }
      if (!greeted) {
        const methodCount = received[1];
        if (methodCount === undefined || received.length < 2 + methodCount) return;
        if (received[0] !== 0x05 || !received.subarray(2, 2 + methodCount).includes(0x00)) {
          socket.end(Buffer.from([0x05, 0xff]));
          finish(null);
          return;
        }
        socket.write(Buffer.from([0x05, 0x00]));
        received = received.subarray(2 + methodCount);
        greeted = true;
      }
      const parsed = parseSocks5Connect(received);
      if (parsed !== undefined) finish(parsed);
    };

    socket.on("data", onData);
    socket.once("close", onClose);
    socket.once("error", onClose);
  });
}

function procHexAddresses(ip: string, port: number): string[] {
  const octets = ip.replace(/^::ffff:/iu, "").split(".").map(Number);
  if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet))) return [];
  const v4 = octets
    .reverse()
    .map((octet) => octet.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  const hexPort = port.toString(16).padStart(4, "0").toUpperCase();
  return [`${v4}:${hexPort}`, `0000000000000000FFFF0000${v4}:${hexPort}`];
}

/** Parses Linux `/proc/net/tcp*` tables to identify the OS UID owning a local loopback connection. */
export function connectionOwnerFromProcTables(
  tables: readonly string[],
  client: { address: string; port: number },
  listener: { address: string; port: number },
): number | undefined {
  const clientEnds = procHexAddresses(client.address, client.port);
  const listenerEnds = procHexAddresses(listener.address, listener.port);
  if (clientEnds.length === 0 || listenerEnds.length === 0) return undefined;
  for (const table of tables) {
    for (const line of table.split("\n").slice(1)) {
      const parts = line.trim().split(/\s+/u);
      const local = parts[1]?.toUpperCase();
      const remote = parts[2]?.toUpperCase();
      const uid = parts[7];
      if (local && remote && uid !== undefined && clientEnds.includes(local) && listenerEnds.includes(remote)) {
        const parsed = Number(uid);
        return Number.isInteger(parsed) ? parsed : undefined;
      }
    }
  }
  return undefined;
}

function normalizeLsofAddress(ip: string): string {
  const unwrapped = ip.replace(/^::ffff:/iu, "");
  return unwrapped.includes(":") && !unwrapped.startsWith("[") ? `[${unwrapped}]` : unwrapped;
}

/**
 * Parses `lsof -nP -iTCP@<addr>:<port> -F un` output on macOS to identify the OS UID owning the
 * client end of a local loopback connection. Without root, `lsof` lists only the current user's
 * processes, so another OS user's socket yields `undefined` (fail closed).
 */
export function connectionOwnerFromLsofOutput(
  output: string,
  client: { address: string; port: number },
  listener: { address: string; port: number },
): number | undefined {
  const expected = `n${normalizeLsofAddress(client.address)}:${client.port}->${normalizeLsofAddress(listener.address)}:${listener.port}`;
  let owner: number | undefined;
  for (const rawLine of output.split("\n")) {
    const line = rawLine.trim();
    if (line.startsWith("p")) {
      owner = undefined;
    } else if (line.startsWith("u")) {
      const parsed = Number(line.slice(1));
      owner = Number.isInteger(parsed) ? parsed : undefined;
    } else if (line === expected) {
      return owner;
    }
  }
  return undefined;
}

export async function verifyLocalOwnerOnDarwin(
  client: { address: string; port: number },
  listener: { address: string; port: number },
  expectedUid: number,
  runLsof: (args: string[]) => Promise<string> = async (args) =>
    (await execFileAsync(MACOS_LSOF_BINARY, args, { timeout: MACOS_LSOF_TIMEOUT_MS, maxBuffer: 512 * 1024 })).stdout,
): Promise<boolean> {
  const clientAddress = normalizeLsofAddress(client.address);
  try {
    const output = await runLsof(["-nP", `-iTCP@${clientAddress}:${client.port}`, "-F", "un"]);
    return connectionOwnerFromLsofOutput(output, client, listener) === expectedUid;
  } catch {
    return false;
  }
}

export async function defaultVerifyLocalOwner(socket: Socket): Promise<boolean> {
  if (typeof process.getuid !== "function") return true;
  const { remoteAddress, remotePort, localAddress, localPort } = socket;
  if (!remoteAddress || !remotePort || !localAddress || !localPort) return false;
  const expectedUid = process.getuid();
  if (process.platform === "darwin") {
    return await verifyLocalOwnerOnDarwin(
      { address: remoteAddress, port: remotePort },
      { address: localAddress, port: localPort },
      expectedUid,
    );
  }
  if (process.platform !== "linux") return true;
  const tables = await Promise.all(LINUX_TCP_TABLES.map((path) => readFile(path, "utf8").catch(() => "")));
  return (
    connectionOwnerFromProcTables(
      tables,
      { address: remoteAddress, port: remotePort },
      { address: localAddress, port: localPort },
    ) === expectedUid
  );
}
