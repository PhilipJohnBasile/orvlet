import { connect as netConnect, isIP, type Socket } from "node:net";
import { buildConnector } from "undici";

const SOCKS_VERSION = 5;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const REPLY_TEXT: Record<number, string> = {
  1: "general SOCKS server failure",
  2: "connection not allowed by ruleset",
  3: "network unreachable",
  4: "host unreachable",
  5: "connection refused",
  6: "TTL expired",
  7: "command not supported",
  8: "address type not supported",
};

export interface Socks5Endpoint {
  host: string;
  port: number;
  username?: string;
  password?: string;
}

export function parseSocks5Url(value: string): Socks5Endpoint {
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `socks5://${value}`);
  } catch {
    throw new Error("SOCKS5 proxy setting is not a valid URL");
  }
  if (url.protocol !== "socks5:" && url.protocol !== "socks5h:") {
    throw new Error("SOCKS5 proxy setting must start with socks5://");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!host) throw new Error("SOCKS5 proxy setting has no host");
  const username = url.username ? decodeURIComponent(url.username) : undefined;
  const password = url.password ? decodeURIComponent(url.password) : undefined;
  return { host, port: Number(url.port) || 1080, username, password };
}

/** Never includes credentials; safe for errors and logs. */
export function describeSocks5(endpoint: Socks5Endpoint): string {
  return `socks5://${endpoint.host.includes(":") ? `[${endpoint.host}]` : endpoint.host}:${endpoint.port}`;
}

class ByteReader {
  private chunks: Buffer[] = [];
  private length = 0;
  private waiter: (() => void) | undefined;
  private failure: Error | undefined;

  private readonly onError = (error: Error) => this.fail(error);
  private readonly onTimeout = () => this.fail(new Error("timed out"));
  private readonly onClose = () => this.fail(new Error("connection closed"));

  private fail(error: Error): void {
    this.failure ??= error;
    this.wake();
  }

  private readonly onData = (chunk: Buffer) => {
    this.chunks.push(chunk);
    this.length += chunk.length;
    this.wake();
  };

  constructor(private readonly socket: Socket) {
    socket.on("data", this.onData);
    socket.on("error", this.onError);
    socket.on("timeout", this.onTimeout);
    socket.on("close", this.onClose);
  }

  release(): void {
    this.socket.off("data", this.onData);
    this.socket.off("error", this.onError);
    this.socket.off("timeout", this.onTimeout);
    this.socket.off("close", this.onClose);
    if (this.length > 0) this.socket.unshift(Buffer.concat(this.chunks));
  }

  private wake(): void {
    const waiter = this.waiter;
    this.waiter = undefined;
    waiter?.();
  }

  async read(count: number): Promise<Buffer> {
    while (this.length < count) {
      if (this.failure) throw this.failure;
      await new Promise<void>((resolve) => {
        this.waiter = resolve;
      });
    }
    const all = Buffer.concat(this.chunks);
    this.chunks = all.length > count ? [all.subarray(count)] : [];
    this.length = all.length - count;
    return all.subarray(0, count);
  }
}

function addressBytes(host: string): Buffer {
  const family = isIP(host);
  if (family === 4) return Buffer.from([1, ...host.split(".").map(Number)]);
  if (family === 6) {
    const groups = expandIpv6(host);
    const out = Buffer.alloc(17);
    out[0] = 4;
    groups.forEach((group, index) => out.writeUInt16BE(group, 1 + index * 2));
    return out;
  }
  const name = Buffer.from(host, "utf8");
  if (name.length === 0 || name.length > 255) throw new Error("target host name length is invalid");
  return Buffer.concat([Buffer.from([3, name.length]), name]);
}

function expandIpv6(host: string): number[] {
  const [head = "", tail] = host.split("::");
  const parse = (part: string) => (part ? part.split(":").map((group) => parseInt(group, 16)) : []);
  const first = parse(head);
  if (tail === undefined) return first;
  const last = parse(tail);
  return [...first, ...Array.from({ length: 8 - first.length - last.length }, () => 0), ...last];
}

/** Performs the RFC 1928 CONNECT handshake (and RFC 1929 login when credentials exist) on `socket`. */
export async function socks5Handshake(
  socket: Socket,
  endpoint: Socks5Endpoint,
  target: { host: string; port: number },
): Promise<void> {
  const reader = new ByteReader(socket);
  try {
    await handshakeSteps(reader, socket, endpoint, target);
  } finally {
    reader.release();
  }
}

async function handshakeSteps(
  reader: ByteReader,
  socket: Socket,
  endpoint: Socks5Endpoint,
  target: { host: string; port: number },
): Promise<void> {
  const hasCredentials = endpoint.username !== undefined;
  socket.write(Buffer.from(hasCredentials ? [SOCKS_VERSION, 2, 0, 2] : [SOCKS_VERSION, 1, 0]));
  const [version, method] = await reader.read(2);
  if (version !== SOCKS_VERSION) throw new Error("the server is not a SOCKS5 proxy");
  if (method === 2 && hasCredentials) {
    const user = Buffer.from(endpoint.username ?? "", "utf8");
    const pass = Buffer.from(endpoint.password ?? "", "utf8");
    if (user.length > 255 || pass.length > 255) throw new Error("credentials are too long");
    socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]));
    const [, status] = await reader.read(2);
    if (status !== 0) throw new Error("username/password was rejected");
  } else if (method !== 0) {
    throw new Error(
      method === 0xff ? "no acceptable authentication method" : "unsupported authentication method",
    );
  }
  const port = Buffer.alloc(2);
  port.writeUInt16BE(target.port);
  socket.write(
    Buffer.concat([Buffer.from([SOCKS_VERSION, 1, 0]), addressBytes(target.host), port]),
  );
  const header = await reader.read(4);
  if (header[0] !== SOCKS_VERSION) throw new Error("malformed reply");
  const reply = header[1] ?? 1;
  if (reply !== 0) throw new Error(REPLY_TEXT[reply] ?? `reply code ${reply}`);
  const atyp = header[3];
  if (atyp === 1) await reader.read(6);
  else if (atyp === 4) await reader.read(18);
  else if (atyp === 3) await reader.read((await reader.read(1))[0]! + 2);
  else throw new Error("malformed reply address type");
}

/** An undici `connect` function that tunnels every connection through the SOCKS5 proxy. */
export function createSocks5Connector(
  endpoint: Socks5Endpoint,
  tls?: { ca?: string[] },
): buildConnector.connector {
  const tlsConnector = buildConnector({ ca: tls?.ca });
  const label = describeSocks5(endpoint);
  return (options, callback) => {
    const targetPort = Number(options.port) || (options.protocol === "https:" ? 443 : 80);
    const targetHost = options.hostname.replace(/^\[|\]$/g, "");
    const socket = netConnect({ host: endpoint.host, port: endpoint.port });
    socket.setNoDelay(true);
    socket.setTimeout(HANDSHAKE_TIMEOUT_MS);
    let settled = false;
    const fail = (error: unknown) => {
      socket.destroy();
      if (settled) return;
      settled = true;
      const reason = error instanceof Error ? error.message : String(error);
      callback(new Error(`SOCKS5 proxy ${label} failed: ${reason}`), null);
    };
    socket.once("connect", () => {
      socks5Handshake(socket, endpoint, { host: targetHost, port: targetPort }).then(() => {
        socket.setTimeout(0);
        if (settled) return;
        settled = true;
        if (options.protocol === "https:") {
          tlsConnector({ ...options, httpSocket: socket }, callback);
        } else {
          callback(null, socket);
        }
      }, fail);
    });
    socket.once("error", fail);
  };
}
