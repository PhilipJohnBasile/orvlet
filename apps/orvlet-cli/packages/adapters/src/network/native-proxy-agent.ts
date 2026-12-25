// First-party zero-dependency HTTP/HTTPS/SOCKS5 proxy agent (specs/native-dependency-diet-and-license-reduction.md).
// Replaces proxy-agent (-24 npm packages) plus quickjs-wasi & embedded QuickJS-NG (closes two strict-audit blockers).
import http from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import tls from "node:tls";

export interface NativeProxyAgentOptions {
  proxyUrl: string;
  targetProtocol: "http:" | "https:";
  ca?: Buffer;
  signal?: AbortSignal;
}

function proxyAuthHeader(proxy: URL): string | undefined {
  if (!proxy.username && !proxy.password) return undefined;
  const user = decodeURIComponent(proxy.username);
  const pass = decodeURIComponent(proxy.password);
  return `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
}

function defaultPort(protocol: string): number {
  if (protocol === "https:") return 443;
  if (protocol === "socks5:" || protocol === "socks5h:" || protocol === "socks:") return 1080;
  return 80;
}

function connectRawSocket(
  proxy: URL,
  ca: Buffer | undefined,
  signal: AbortSignal | undefined,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("Proxy connection aborted"));
      return;
    }
    const host = proxy.hostname;
    const port = proxy.port ? Number(proxy.port) : defaultPort(proxy.protocol);
    let settled = false;
    const sock: net.Socket =
      proxy.protocol === "https:"
        ? tls.connect({ host, port, servername: host, ca })
        : net.connect({ host, port });

    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
      // Keep the once listener through stream handoff. A reset can arrive
      // between handshake reads or after cancellation has detached the reader.
      sock.off("connect", onReady);
      sock.off("secureConnect", onReady);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const err = signal?.reason instanceof Error ? signal.reason : new Error("Proxy connection aborted");
      sock.destroy();
      reject(err);
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onReady = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(sock);
    };

    signal?.addEventListener("abort", onAbort, { once: true });
    sock.once("error", onError);
    sock.once(proxy.protocol === "https:" ? "secureConnect" : "connect", onReady);
  });
}

function establishHttpConnectTunnel(
  proxySocket: net.Socket,
  proxy: URL,
  targetHost: string,
  targetPort: number,
  signal: AbortSignal | undefined,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      proxySocket.destroy();
      reject(signal.reason instanceof Error ? signal.reason : new Error("Proxy CONNECT aborted"));
      return;
    }
    let settled = false;
    let buf = Buffer.alloc(0);
    const authority = targetHost.includes(":") ? `[${targetHost}]:${targetPort}` : `${targetHost}:${targetPort}`;
    const auth = proxyAuthHeader(proxy);
    const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`];
    if (auth) lines.push(`Proxy-Authorization: ${auth}`);
    lines.push("Proxy-Connection: Keep-Alive", "", "");

    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
      proxySocket.off("data", onData);
      proxySocket.off("error", onError);
      proxySocket.off("end", onEnd);
      proxySocket.off("close", onEnd);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      proxySocket.destroy();
      reject(err);
    };
    const onAbort = () => fail(signal?.reason instanceof Error ? signal.reason : new Error("Proxy CONNECT aborted"));
    const onError = (err: Error) => fail(err);
    const onEnd = () => fail(new Error("Proxy closed connection during CONNECT handshake"));
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const headerEnd = buf.indexOf("\r\n\r\n");
      if (headerEnd === -1) {
        if (buf.length > 65_536) fail(new Error("Proxy CONNECT response headers exceeded 64 KiB"));
        return;
      }
      const headerText = buf.subarray(0, headerEnd).toString("latin1");
      const statusLine = headerText.split("\r\n")[0] ?? "";
      const match = /^HTTP\/1\.[01]\s+(\d{3})/i.exec(statusLine);
      const statusCode = match ? Number(match[1]) : 0;
      const remainder = buf.subarray(headerEnd + 4);
      if (statusCode < 200 || statusCode >= 300) {
        fail(new Error(`Proxy CONNECT failed with status ${statusCode || statusLine}`));
        return;
      }
      settled = true;
      cleanup();
      if (remainder.length > 0) proxySocket.unshift(remainder);
      resolve(proxySocket);
    };

    signal?.addEventListener("abort", onAbort, { once: true });
    proxySocket.on("data", onData);
    proxySocket.once("error", onError);
    proxySocket.once("end", onEnd);
    proxySocket.once("close", onEnd);
    proxySocket.write(lines.join("\r\n"));
  });
}

function readExactBytes(socket: net.Socket, count: number, signal: AbortSignal | undefined): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
      socket.off("readable", onReadable);
      socket.off("error", fail);
      socket.off("end", onEnd);
      socket.off("close", onEnd);
    };
    const fail = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onAbort = () => fail(signal?.reason instanceof Error ? signal.reason : new Error("SOCKS5 aborted"));
    const onEnd = () => fail(new Error("SOCKS5 proxy closed connection unexpectedly"));
    // Consume one field in paused mode. A single packet can contain the entire CONNECT reply.
    const onReadable = () => {
      const field: Buffer | null = socket.read(count);
      if (field === null) return;
      if (field.length !== count) return onEnd();
      cleanup();
      resolve(field);
    };
    if (signal?.aborted) return onAbort();
    if (socket.destroyed || socket.readableEnded) return onEnd();
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.on("readable", onReadable);
    socket.once("error", fail);
    socket.once("end", onEnd);
    socket.once("close", onEnd);
    onReadable();
  });
}

async function establishSocks5Tunnel(
  sock: net.Socket,
  proxy: URL,
  targetHost: string,
  targetPort: number,
  signal: AbortSignal | undefined,
): Promise<net.Socket> {
  signal?.throwIfAborted();
  const hasAuth = Boolean(proxy.username || proxy.password);
  sock.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
  const greeting = await readExactBytes(sock, 2, signal);
  if (greeting[0] !== 0x05 || (greeting[1] !== 0 && !(hasAuth && greeting[1] === 0x02))) throw new Error("SOCKS5 proxy rejected auth methods");
  if (greeting[1] === 0x02) {
    const user = Buffer.from(decodeURIComponent(proxy.username));
    const pass = Buffer.from(decodeURIComponent(proxy.password));
    if (!user.length || !pass.length || user.length > 255 || pass.length > 255) {
      throw new Error("SOCKS5 authentication fields must contain 1 to 255 bytes");
    }
    sock.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
    const authResp = await readExactBytes(sock, 2, signal);
    if (authResp[0] !== 0x01 || authResp[1] !== 0x00) throw new Error("SOCKS5 authentication failed");
  }
  const hostBuf = Buffer.from(targetHost, "utf8");
  if (!hostBuf.length || hostBuf.length > 255) throw new Error("Invalid SOCKS5 host length");
  const req = Buffer.allocUnsafe(7 + hostBuf.length);
  req[0] = 0x05;
  req[1] = 0x01; // CONNECT
  req[2] = 0x00;
  req[3] = 0x03; // DOMAINNAME
  req[4] = hostBuf.length;
  hostBuf.copy(req, 5);
  req.writeUInt16BE(targetPort, 5 + hostBuf.length);
  sock.write(req);

  const head = await readExactBytes(sock, 4, signal);
  if (head[0] !== 0x05 || head[1] !== 0x00 || head[2] !== 0x00) throw new Error(`SOCKS5 CONNECT failed with code ${head[1]}`);
  if (head[3] === 0x01) await readExactBytes(sock, 6, signal);
  else if (head[3] === 0x04) await readExactBytes(sock, 18, signal);
  else if (head[3] === 0x03) {
    const len = (await readExactBytes(sock, 1, signal))[0]!;
    if (!len) throw new Error("Empty SOCKS5 domain");
    await readExactBytes(sock, len + 2, signal);
  } else {
    throw new Error("Unsupported SOCKS5 address type");
  }
  return sock;
}

export class NativeProxyAgent extends http.Agent {
  readonly protocol: string;
  readonly defaultPort: number;
  private readonly proxy: URL;
  private readonly targetProtocol: "http:" | "https:";
  private readonly ca: Buffer | undefined;
  private readonly signal: AbortSignal | undefined;
  private readonly pendingSockets = new Set<net.Socket>();

  constructor(options: NativeProxyAgentOptions) {
    super({ keepAlive: false });
    this.proxy = new URL(options.proxyUrl);
    this.targetProtocol = options.targetProtocol;
    this.protocol = options.targetProtocol;
    this.defaultPort = options.targetProtocol === "https:" ? 443 : 80;
    this.ca = options.ca;
    this.signal = options.signal;
  }

  override destroy(): void {
    for (const sock of this.pendingSockets) {
      if (!sock.destroyed) sock.destroy();
    }
    this.pendingSockets.clear();
    super.destroy();
  }

  addRequest(req: http.ClientRequest, options: http.RequestOptions): void {
    const isSocks =
      this.proxy.protocol === "socks5:" ||
      this.proxy.protocol === "socks5h:" ||
      this.proxy.protocol === "socks:";
    // For plain HTTP targets over HTTP/HTTPS proxy, rewrite path to absolute-form URI and add Proxy-Authorization.
    if (this.targetProtocol === "http:" && !isSocks) {
      const host = String(options.hostname ?? options.host ?? "localhost");
      const portPart = options.port && Number(options.port) !== 80 ? `:${options.port}` : "";
      const relPath = req.path.startsWith("http://") ? req.path : `http://${host}${portPart}${req.path}`;
      req.path = relPath;
      const auth = proxyAuthHeader(this.proxy);
      if (auth && !req.getHeader("proxy-authorization")) {
        req.setHeader("proxy-authorization", auth);
      }
    }
    (http.Agent.prototype as unknown as { addRequest(r: http.ClientRequest, o: http.RequestOptions): void }).addRequest.call(this, req, options);
  }

  override createConnection(
    options: http.ClientRequestArgs & { host?: string; hostname?: string; port?: number | string },
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex {
    const done = callback ?? (() => undefined);
    const targetHost = String(options.hostname ?? options.host ?? "localhost");
    const targetPort = Number(options.port || (this.targetProtocol === "https:" ? 443 : 80));
    const isSocks =
      this.proxy.protocol === "socks5:" ||
      this.proxy.protocol === "socks5h:" ||
      this.proxy.protocol === "socks:";

    (async () => {
      const raw = await connectRawSocket(this.proxy, this.ca, this.signal);
      this.pendingSockets.add(raw);
      try {
        if (isSocks) {
          await establishSocks5Tunnel(raw, this.proxy, targetHost, targetPort, this.signal);
        } else if (this.targetProtocol === "https:") {
          await establishHttpConnectTunnel(raw, this.proxy, targetHost, targetPort, this.signal);
        }
        this.signal?.throwIfAborted();
        if (raw.destroyed) throw new Error("Proxy connection closed during handshake");
        if (this.targetProtocol === "http:") return raw;
        return tls.connect({
          socket: raw,
          servername: net.isIP(targetHost) ? undefined : targetHost,
          ca: this.ca,
        });
      } catch (error) {
        raw.destroy();
        throw error;
      } finally {
        this.pendingSockets.delete(raw);
      }
    })().then(
      (stream) => done(null, stream),
      (err: unknown) => done(err instanceof Error ? err : new Error(String(err)), undefined as unknown as Duplex),
    );
    return undefined as unknown as Duplex;
  }
}
