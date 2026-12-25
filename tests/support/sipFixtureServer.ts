// Loopback SIP user-agent fixture (specs/sip-call-control-row1536.md, "Verification"): a registrar
// with digest authentication plus the far-end user agent, on 127.0.0.1 over real UDP or TCP
// sockets. It speaks plain SIP/2.0 to the Host's connector and records everything it receives.
import { createSocket, type Socket as UdpSocket } from "node:dgram";
import { createServer, type Server, type Socket as TcpSocket } from "node:net";
import { frameSipStream, header, headerParam, parseSipWire, randomToken, serializeSip, verifyDigestAuthorization, type SipMessage } from "../../packages/services/src/system/sipWire.ts";

export interface Received {
  message: SipMessage;
  text: string;
}

export class SipFixtureServer {
  readonly realm = "loopback.test";
  readonly nonce = randomToken(12);
  received: Received[] = [];
  contact: { address: string; port: number; user: string } | undefined;
  /** When set, the next request of this method is dropped once (UDP retransmission check). */
  dropNext: string | undefined;
  /** Answer REFER requests with this status (default 202). */
  referStatus = 202;
  private udp: UdpSocket | undefined;
  private tcpServer: Server | undefined;
  private tcpClient: TcpSocket | undefined;
  private waiters: Array<{ match: (entry: Received) => boolean; resolve: (entry: Received) => void }> = [];
  port = 0;

  constructor(readonly transport: "udp" | "tcp", readonly password: string) {}

  async start(): Promise<void> {
    if (this.transport === "udp") {
      const socket = createSocket("udp4");
      this.udp = socket;
      socket.on("message", (data, rinfo) => this.onMessage(data.toString("utf8"), { address: rinfo.address, port: rinfo.port }));
      await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
      this.port = socket.address().port;
    } else {
      const server = createServer((client) => {
        this.tcpClient = client;
        let buffer = Buffer.alloc(0);
        client.on("data", (chunk: Buffer) => {
          buffer = Buffer.concat([buffer, chunk]);
          const framed = frameSipStream(buffer);
          buffer = Buffer.from(framed.rest);
          for (const text of framed.messages) this.onMessage(text, { address: client.remoteAddress ?? "", port: client.remotePort ?? 0 });
        });
        client.on("error", () => undefined);
      });
      this.tcpServer = server;
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      this.port = typeof address === "object" && address ? address.port : 0;
    }
  }

  async stop(): Promise<void> {
    this.udp?.close();
    this.tcpClient?.destroy();
    await new Promise<void>((resolve) => (this.tcpServer ? this.tcpServer.close(() => resolve()) : resolve()));
  }

  /** Sends raw SIP text to the registered contact; `fromPort` sends from another UDP socket (spoof check). */
  async sendRaw(text: string, options: { otherSocket?: boolean } = {}): Promise<void> {
    if (!this.contact) throw new Error("Nothing registered.");
    if (this.transport === "tcp") {
      this.tcpClient!.write(text);
      return;
    }
    if (options.otherSocket) {
      const other = createSocket("udp4");
      await new Promise<void>((resolve) => other.bind(0, "127.0.0.1", resolve));
      await new Promise<void>((resolve) => other.send(Buffer.from(text), this.contact!.port, this.contact!.address, () => resolve()));
      other.close();
      return;
    }
    this.udp!.send(Buffer.from(text), this.contact.port, this.contact.address);
  }

  waitFor(match: (entry: Received) => boolean, timeoutMs = 5_000, from = 0): Promise<Received> {
    const existing = this.received.slice(from).find(match);
    if (existing) return Promise.resolve(existing);
    return new Promise<Received>((resolve, reject) => {
      const waiter = { match, resolve: (entry: Received) => { clearTimeout(timer); resolve(entry); } };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((entry) => entry !== waiter);
        reject(new Error("The SIP fixture timed out waiting for a message."));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  count(match: (entry: Received) => boolean): number {
    return this.received.filter(match).length;
  }

  private reply(request: SipMessage, status: number, reason: string, extra: Array<[string, string]> = []): string {
    const map = new Map<string, string[]>();
    map.set("via", request.headers.get("via") ?? []);
    map.set("from", [header(request, "from") ?? ""]);
    const to = header(request, "to") ?? "";
    map.set("to", [headerParam(to, "tag") ? to : `${to};tag=${randomToken(4)}`]);
    map.set("call-id", [header(request, "call-id") ?? ""]);
    map.set("cseq", [header(request, "cseq") ?? ""]);
    for (const [name, value] of extra) map.set(name, [value]);
    return serializeSip({ status, reason, headers: map, body: "" });
  }

  private sendTo(text: string, peer: { address: string; port: number }) {
    if (this.transport === "tcp") this.tcpClient!.write(text);
    else this.udp!.send(Buffer.from(text), peer.port, peer.address);
  }

  private onMessage(text: string, peer: { address: string; port: number }) {
    const message = parseSipWire(text);
    if (message.method && this.dropNext === message.method) {
      this.dropNext = undefined;
      return;
    }
    const entry = { message, text };
    this.received.push(entry);
    for (const waiter of [...this.waiters]) {
      if (waiter.match(entry)) {
        this.waiters = this.waiters.filter((other) => other !== waiter);
        waiter.resolve(entry);
      }
    }
    if (message.method === "REGISTER") {
      const authorization = header(message, "authorization");
      if (!authorization) {
        this.sendTo(this.reply(message, 401, "Unauthorized", [["www-authenticate", `Digest realm="${this.realm}", nonce="${this.nonce}", algorithm=MD5, qop="auth"`]]), peer);
        return;
      }
      if (!verifyDigestAuthorization({ authorization, method: "REGISTER", password: this.password, nonce: this.nonce, realm: this.realm })) {
        this.sendTo(this.reply(message, 403, "Forbidden"), peer);
        return;
      }
      const contact = header(message, "contact") ?? "";
      const match = /sip:([^@]+)@([^:;>]+):(\d+)/u.exec(contact);
      const expires = Number(header(message, "expires") ?? "300");
      if (match && expires > 0) this.contact = { user: match[1]!, address: this.transport === "udp" ? peer.address : match[2]!, port: this.transport === "udp" ? peer.port : Number(match[3]) };
      this.sendTo(this.reply(message, 200, "OK", [["contact", `${contact}`], ["expires", String(expires)]]), peer);
      return;
    }
    if (message.method === "BYE") this.sendTo(this.reply(message, 200, "OK"), peer);
    if (message.method === "REFER") this.sendTo(this.reply(message, this.referStatus, this.referStatus === 202 ? "Accepted" : "Refused"), peer);
  }
}

/** Builds a request from the far end to the registered contact. */
export function farEndRequest(input: {
  method: string;
  contactUser: string;
  contactPort: number;
  transport: "udp" | "tcp";
  callId: string;
  cseq: number;
  fromTag: string;
  toTag?: string;
  branch?: string;
  extra?: Array<[string, string]>;
  body?: string;
  serverPort: number;
}): string {
  const map = new Map<string, string[]>();
  map.set("via", [`SIP/2.0/${input.transport.toUpperCase()} 127.0.0.1:${input.serverPort};branch=${input.branch ?? `z9hG4bK${randomToken(6)}`}`]);
  map.set("max-forwards", ["70"]);
  map.set("from", [`<sip:caller@loopback.test>;tag=${input.fromTag}`]);
  map.set("to", [`<sip:orvlet@loopback.test>${input.toTag ? `;tag=${input.toTag}` : ""}`]);
  map.set("call-id", [input.callId]);
  map.set("cseq", [`${input.cseq} ${input.method === "ACK" || input.method === "CANCEL" ? input.method : input.method}`]);
  map.set("contact", [`<sip:caller@127.0.0.1:${input.serverPort};transport=${input.transport}>`]);
  for (const [name, value] of input.extra ?? []) map.set(name, [value]);
  if (input.body) map.set("content-type", [input.method === "NOTIFY" ? "message/sipfrag;version=2.0" : "application/sdp"]);
  return serializeSip({
    method: input.method,
    uri: `sip:${input.contactUser}@127.0.0.1:${input.contactPort};transport=${input.transport}`,
    headers: map,
    body: input.body ?? "",
  });
}
