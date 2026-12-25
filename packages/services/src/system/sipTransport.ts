// Sockets and client transactions of the Local Host SIP connector (specs/sip-call-control-row1536.md,
// "Transport"): one UDP socket or one TCP connection to the user's configured server, stream
// framing, and client transactions with RFC 3261's bounded UDP retransmission (T1 doubling, capped
// at T2 for non-INVITE requests, ending after 64·T1). No reconnect: a socket error or a closed TCP
// connection is reported once through `onFailure`.
import { createSocket, type Socket as UdpSocket } from "node:dgram";
import { lookup } from "node:dns/promises";
import { connect as connectTcp, type Socket as TcpSocket } from "node:net";
import { frameSipStream, header, headerParam, serializeSip, type SipMessage } from "./sipWire.js";

export interface Peer {
  address: string;
  port: number;
}

interface ClientTransaction {
  method: string;
  resolve: (message: SipMessage) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
  deadline: ReturnType<typeof setTimeout>;
}

export function isLoopback(address: string): boolean {
  return address === "::1" || address.startsWith("127.");
}

export class SipTransport {
  server: Peer | undefined;
  local: Peer | undefined;
  private udp: UdpSocket | undefined;
  private tcp: TcpSocket | undefined;
  private buffer = Buffer.alloc(0);
  private closed = false;
  private readonly transactions = new Map<string, ClientTransaction>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  readonly t2: number;

  constructor(
    private readonly options: {
      transport: "udp" | "tcp";
      t1: number;
      /** `via` is "tcp" for the connector's own TCP connection, else the UDP source. */
      onMessage: (text: string, source: Peer, via: "tcp" | Peer) => void;
      onFailure: (message: string) => void;
    },
  ) {
    this.t2 = Math.max(options.t1, 4000);
  }

  get isTcp(): boolean {
    return this.tcp !== undefined;
  }

  /** Resolves the server, opens the socket and learns the local address the Contact names. */
  async open(host: string, port: number): Promise<void> {
    const resolved = await lookup(host, { family: 4 });
    const server = { address: resolved.address, port };
    this.server = server;
    const loopback = isLoopback(server.address);
    if (this.options.transport === "udp") {
      const socket = createSocket("udp4");
      this.udp = socket;
      socket.on("message", (data, rinfo) => {
        const source = { address: rinfo.address, port: rinfo.port };
        this.options.onMessage(data.toString("utf8"), source, source);
      });
      socket.on("error", (error) => this.fail(`SIP socket error: ${error.message}`));
      // A loopback server is reached from the loopback interface only; another server is the
      // user's own registrar, reached from any local address.
      await new Promise<void>((resolve) => socket.bind(0, loopback ? "127.0.0.1" : "0.0.0.0", resolve));
      const bound = socket.address();
      this.local = { address: loopback ? "127.0.0.1" : bound.address, port: bound.port };
      return;
    }
    const socket = connectTcp({ host: server.address, port: server.port, ...(loopback ? { localAddress: "127.0.0.1" } : {}) });
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", () => resolve());
      socket.once("error", reject);
    });
    this.tcp = socket;
    this.local = { address: socket.localAddress ?? "127.0.0.1", port: socket.localPort ?? 0 };
    socket.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      try {
        const framed = frameSipStream(this.buffer);
        this.buffer = Buffer.from(framed.rest);
        for (const text of framed.messages) this.options.onMessage(text, server, "tcp");
      } catch (error) {
        this.fail(error instanceof Error ? error.message : String(error));
      }
    });
    socket.on("error", (error) => this.fail(`SIP connection error: ${error.message}`));
    socket.on("close", () => this.fail("The SIP server closed the connection. Connect again to register."));
  }

  /** Sends to the server (TCP: the connection; UDP: `peer`, default the server). */
  send(text: string, peer: Peer | undefined = this.server): void {
    if (this.tcp) {
      this.tcp.write(text);
      return;
    }
    if (!this.udp || !peer) throw new Error("The SIP connector is not connected.");
    this.udp.send(Buffer.from(text, "utf8"), peer.port, peer.address);
  }

  later(ms: number, run: () => void): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      run();
    }, ms);
    this.timers.add(timer);
    return timer;
  }

  /** Sends a client request; on UDP retransmits until a final response or 64·T1. */
  request(message: SipMessage): Promise<SipMessage> {
    const branch = headerParam(header(message, "via"), "branch")!;
    const text = serializeSip(message);
    const t1 = this.options.t1;
    return new Promise<SipMessage>((resolve, reject) => {
      const transaction: ClientTransaction = {
        method: message.method!,
        resolve,
        reject,
        deadline: this.later(64 * t1, () => {
          this.transactions.delete(branch);
          if (transaction.timer) clearTimeout(transaction.timer);
          reject(new Error(`No final response to ${message.method} within ${(64 * t1) / 1000} s.`));
        }),
      };
      this.transactions.set(branch, transaction);
      let interval = t1;
      const retransmit = () => {
        if (!this.transactions.has(branch) || this.tcp) return;
        this.send(text);
        interval = message.method === "INVITE" ? interval * 2 : Math.min(interval * 2, this.t2);
        transaction.timer = this.later(interval, retransmit);
      };
      this.send(text);
      if (!this.tcp) transaction.timer = this.later(interval, retransmit);
    });
  }

  /** Settles the client transaction a final response belongs to; returns its method, if any. */
  settle(response: SipMessage): string | undefined {
    if ((response.status ?? 0) < 200) return undefined;
    const branch = headerParam(header(response, "via"), "branch") ?? "";
    const transaction = this.transactions.get(branch);
    if (!transaction) return undefined;
    this.transactions.delete(branch);
    if (transaction.timer) clearTimeout(transaction.timer);
    clearTimeout(transaction.deadline);
    transaction.resolve(response);
    return transaction.method;
  }

  close(): void {
    this.closed = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    for (const transaction of this.transactions.values()) {
      if (transaction.timer) clearTimeout(transaction.timer);
      clearTimeout(transaction.deadline);
      transaction.reject(new Error("The SIP connector closed."));
    }
    this.transactions.clear();
    this.udp?.close();
    this.udp = undefined;
    this.tcp?.destroy();
    this.tcp = undefined;
  }

  private fail(message: string): void {
    if (this.closed) return;
    this.options.onFailure(message);
  }
}
