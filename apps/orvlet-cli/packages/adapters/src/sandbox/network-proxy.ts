// Loopback HTTP/HTTPS proxy for the command sandbox's network allowlist mode
// (specs/command-sandbox.md, "Network allowlist"). It never decrypts TLS: HTTPS goes through
// CONNECT tunnels, plain HTTP requests are forwarded once. Every request carries the credential of
// the command that made it, and the command's own decision port says whether the host is allowed.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { createServer, connect as netConnect, isIP, type Server, type Socket } from "node:net";
import type {
  ExecutionNetworkAccessDecision,
  ExecutionNetworkAccessPort,
  ExecutionNetworkAccessRequest,
} from "@orvlet/contracts";
import {
  CREDENTIAL_BROKER_PATH_PREFIX,
  credentialBrokerEnvName,
  type CredentialBrokerRule,
} from "@orvlet/shared/credential-broker";
import { basicPasswordFromHeaders, handleBrokerRequest, parseBrokerRequestTarget } from "./credential-broker-route.js";
import {
  parseProxyRequestHead,
  parseProxyTarget,
  proxyCredentialFromHeaders,
  isLocalOrPrivateAddress,
  forwardedHead,
} from "./network-proxy-protocol.js";
export {
  parseProxyRequestHead,
  proxyHeaderValue,
  parseProxyTarget,
  proxyCredentialFromHeaders,
  isLocalOrPrivateAddress,
  forwardedHead,
} from "./network-proxy-protocol.js";
export type { ParsedProxyRequestHead, ProxyTarget } from "./network-proxy-protocol.js";

/** User name placed in the proxy URL; only the password (the command's credential) is checked. */
export const NETWORK_PROXY_USER = "orvlet";

/** Header naming why the proxy refused a request. */
export const NETWORK_PROXY_ERROR_HEADER = "X-Orvlet-Proxy-Error";

const MAX_HEAD_BYTES = 64 * 1024;
const HEAD_TIMEOUT_MS = 30_000;
const CONNECT_TIMEOUT_MS = 30_000;
export type NetworkProxyLookup = (host: string) => Promise<string[]>;

async function defaultLookup(host: string): Promise<string[]> {
  const results = await dnsLookup(host, { all: true, verbatim: true });
  return results.map((entry) => entry.address);
}

export interface CommandNetworkProxyOptions {
  /** Test seam for name resolution. */
  lookup?: NetworkProxyLookup;
}

/** What one command needs to use the proxy. */
export interface NetworkProxyLease {
  port: number;
  /** Environment for the command: proxy variables pointing at this lease. */
  env: Record<string, string>;
  /** Ends the lease: its credential stops working and its open connections are closed. */
  release(): void;
}

interface LeaseRecord {
  credential: Buffer;
  /** Credential brokers of the command (specs/credential-broker.md). */
  brokers: readonly CredentialBrokerRule[];
  access: ExecutionNetworkAccessPort;
  controller: AbortController;
  sockets: Set<Socket>;
}

/**
 * One loopback listener shared by the commands that currently run in allowlist mode. The listener
 * opens with the first lease and closes after the last lease is released.
 */
export class CommandNetworkProxy {
  private server?: Server;

  private listening?: Promise<number>;

  private readonly leases = new Set<LeaseRecord>();

  private readonly lookup: NetworkProxyLookup;

  private closed = false;

  private port?: number;

  constructor(options: CommandNetworkProxyOptions = {}) {
    this.lookup = options.lookup ?? defaultLookup;
  }

  /** Number of active leases (for tests and diagnostics). */
  get activeLeaseCount(): number {
    return this.leases.size;
  }

  get isListening(): boolean {
    return this.server?.listening === true;
  }

  async acquire(
    access: ExecutionNetworkAccessPort,
    options: { credentialBrokers?: readonly CredentialBrokerRule[] } = {},
  ): Promise<NetworkProxyLease> {
    if (this.closed) throw new Error("The network proxy is shut down");
    const record: LeaseRecord = {
      brokers: options.credentialBrokers ?? [],
      credential: randomBytes(24),
      access,
      controller: new AbortController(),
      sockets: new Set(),
    };
    this.leases.add(record);
    let port: number;
    try {
      port = await this.listen();
    } catch (error) {
      this.leases.delete(record);
      throw error;
    }
    const url = `http://${NETWORK_PROXY_USER}:${record.credential.toString("hex")}@127.0.0.1:${port}`;
    const env: Record<string, string> = {
      HTTP_PROXY: url,
      HTTPS_PROXY: url,
      ALL_PROXY: url,
      http_proxy: url,
      https_proxy: url,
      all_proxy: url,
      NO_PROXY: "",
      no_proxy: "",
      // Node.js 24+ built-in fetch and http honor the proxy variables only with this switch.
      NODE_USE_ENV_PROXY: "1",
      // Each broker's URL on this proxy; the secret stays in the agent (specs/credential-broker.md).
      ...Object.fromEntries(
        record.brokers.map((rule) => [
          credentialBrokerEnvName(rule.name),
          `http://${NETWORK_PROXY_USER}:${record.credential.toString("hex")}@127.0.0.1:${port}${CREDENTIAL_BROKER_PATH_PREFIX}${rule.name}`,
        ]),
      ),
    };
    let released = false;
    return {
      port,
      env,
      release: () => {
        if (released) return;
        released = true;
        this.endLease(record);
      },
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const record of [...this.leases]) this.endLease(record);
    await this.stopListening();
  }

  private endLease(record: LeaseRecord): void {
    if (!this.leases.delete(record)) return;
    record.controller.abort();
    for (const socket of record.sockets) socket.destroy();
    record.sockets.clear();
    if (this.leases.size === 0) void this.stopListening();
  }

  private listen(): Promise<number> {
    if (this.listening) return this.listening;
    const server = createServer((socket) => this.handleClient(socket));
    this.server = server;
    const listening = new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
        server.off("error", reject);
        const address = server.address();
        if (address && typeof address === "object") {
          this.port = address.port;
          resolve(address.port);
        }
        else reject(new Error("The network proxy has no port"));
      });
    });
    this.listening = listening;
    listening.catch(() => {
      if (this.listening === listening) {
        this.listening = undefined;
        this.server = undefined;
      }
    });
    // The proxy must never keep the agent runtime alive on its own.
    server.unref();
    return listening;
  }

  private async stopListening(): Promise<void> {
    const server = this.server;
    const listening = this.listening;
    this.server = undefined;
    this.listening = undefined;
    this.port = undefined;
    if (!server) return;
    await listening?.catch(() => undefined);
    // A lease acquired from now on opens a fresh listener; this one always closes.
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private findLease(credential: string | undefined): LeaseRecord | undefined {
    if (!credential || !/^[0-9a-f]{48}$/u.test(credential)) return undefined;
    const presented = Buffer.from(credential, "hex");
    for (const record of this.leases) {
      if (presented.length === record.credential.length && timingSafeEqual(presented, record.credential)) {
        return record;
      }
    }
    return undefined;
  }

  private handleClient(client: Socket): void {
    client.on("error", () => client.destroy());
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => client.destroy(), HEAD_TIMEOUT_MS);
    timer.unref();
    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      size += chunk.length;
      const buffered = Buffer.concat(chunks);
      const end = buffered.indexOf("\r\n\r\n");
      if (end < 0) {
        if (size > MAX_HEAD_BYTES) {
          clearTimeout(timer);
          client.off("data", onData);
          respond(client, 431, "Request Header Fields Too Large", "The request head is too large.");
        }
        return;
      }
      clearTimeout(timer);
      client.off("data", onData);
      client.pause();
      const head = buffered.subarray(0, end).toString("latin1");
      const rest = buffered.subarray(end + 4);
      void this.handleRequest(client, head, rest).catch(() => client.destroy());
    };
    client.on("data", onData);
  }

  private async handleRequest(client: Socket, head: string, rest: Buffer): Promise<void> {
    const parsed = parseProxyRequestHead(head);
    if (!parsed) {
      respond(client, 400, "Bad Request", "Orvlet network proxy: malformed request.");
      return;
    }
    const brokerTarget = parseBrokerRequestTarget(parsed.target, this.port);
    const lease = this.findLease(
      proxyCredentialFromHeaders(parsed.headerLines) ??
        (brokerTarget ? basicPasswordFromHeaders(parsed.headerLines, "authorization") : undefined),
    );
    if (!lease) {
      respond(
        client,
        407,
        "Proxy Authentication Required",
        "Orvlet network proxy: this request does not belong to a running sandboxed command.",
        { "Proxy-Authenticate": 'Basic realm="Orvlet command sandbox"' },
      );
      return;
    }
    lease.sockets.add(client);
    client.once("close", () => lease.sockets.delete(client));
    if (brokerTarget) {
      await handleBrokerRequest({
        client,
        method: parsed.method,
        headerLines: parsed.headerLines,
        rest,
        target: brokerTarget,
        rules: lease.brokers,
        signal: lease.controller.signal,
      });
      return;
    }
    const target = parseProxyTarget(parsed.method, parsed.target);
    if (!target) {
      respond(
        client,
        400,
        "Bad Request",
        "Orvlet network proxy: only CONNECT host:port and http:// requests are supported.",
      );
      return;
    }
    const request: ExecutionNetworkAccessRequest = {
      host: target.host,
      port: target.port,
      protocol: parsed.method.toUpperCase() === "CONNECT" ? "https" : "http",
    };
    let decision: ExecutionNetworkAccessDecision;
    try {
      decision = await lease.access.decide(request, lease.controller.signal);
    } catch {
      decision = {
        allowed: false,
        refusal: "blocked-by-allowlist",
        message: "The network access request was cancelled.",
      };
    }
    if (client.destroyed) return;
    if (!decision.allowed) {
      lease.access.onRefused?.(request, decision.message);
      respond(client, 403, "Forbidden", `Orvlet command sandbox: ${decision.message}`, {
        [NETWORK_PROXY_ERROR_HEADER]: decision.refusal,
      });
      return;
    }
    let addresses: string[];
    try {
      addresses = isIP(target.host) ? [target.host] : await this.lookup(target.host);
    } catch {
      respond(client, 502, "Bad Gateway", `Orvlet network proxy: could not resolve ${target.host}.`);
      return;
    }
    const usable = decision.allowLocalAddress
      ? addresses
      : addresses.filter((address) => !isLocalOrPrivateAddress(address));
    const address = usable[0];
    if (!address) {
      const message = `${target.host} resolves to a local or private network address, which is allowed only for hosts listed exactly in Settings > Command sandbox.`;
      lease.access.onRefused?.(request, message);
      respond(client, 403, "Forbidden", `Orvlet command sandbox: ${message}`, {
        [NETWORK_PROXY_ERROR_HEADER]: "blocked-local-address",
      });
      return;
    }
    if (client.destroyed || lease.controller.signal.aborted) {
      client.destroy();
      return;
    }
    const upstream = await connectUpstream(address, target.port).catch(() => undefined);
    if (!upstream) {
      respond(client, 502, "Bad Gateway", `Orvlet network proxy: could not connect to ${target.host}:${target.port}.`);
      return;
    }
    if (client.destroyed || lease.controller.signal.aborted) {
      upstream.destroy();
      client.destroy();
      return;
    }
    lease.sockets.add(upstream);
    upstream.once("close", () => lease.sockets.delete(upstream));
    upstream.on("error", () => client.destroy());
    upstream.once("close", () => client.destroy());
    client.once("close", () => upstream.destroy());
    if (parsed.method === "CONNECT") {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    } else {
      upstream.write(forwardedHead(parsed, target));
    }
    if (rest.length > 0) upstream.write(rest);
    client.pipe(upstream);
    upstream.pipe(client);
    client.resume();
  }
}

function connectUpstream(address: string, port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: address, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("connect timeout"));
    }, CONNECT_TIMEOUT_MS);
    timer.unref();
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

function respond(
  socket: Socket,
  status: number,
  statusText: string,
  body: string,
  headers: Record<string, string> = {},
): void {
  if (socket.destroyed) return;
  const text = `${body}\n`;
  const lines = [
    `HTTP/1.1 ${status} ${statusText}`,
    "Content-Type: text/plain; charset=utf-8",
    `Content-Length: ${Buffer.byteLength(text)}`,
    "Connection: close",
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
  ];
  socket.end(`${lines.join("\r\n")}\r\n\r\n${text}`);
}
