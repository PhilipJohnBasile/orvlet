// A minimal far-end SIP user agent over TCP for the row 1536 container acceptance: registers with
// digest auth, places calls through the SIP server, ACKs, cancels and answers in-dialog requests.
import { connect, type Socket } from "node:net";
import {
  addressUri,
  digestAuthorization,
  frameSipStream,
  header,
  headerParam,
  headers,
  parseDigestChallenge,
  parseSipWire,
  randomToken,
  serializeSip,
  type SipMessage,
} from "../../packages/services/src/system/sipWire.ts";

const SDP = "v=0\r\no=caller 1 1 IN IP4 127.0.0.1\r\ns=-\r\nc=IN IP4 127.0.0.1\r\nt=0 0\r\nm=audio 40000 RTP/AVP 0\r\na=rtpmap:0 PCMU/8000\r\n";

export class SipCaller {
  received: SipMessage[] = [];
  private socket: Socket | undefined;
  private buffer = Buffer.alloc(0);
  private waiters: Array<{ match: (message: SipMessage) => boolean; resolve: (message: SipMessage) => void }> = [];
  private cseq = 1;
  private local = { address: "127.0.0.1", port: 0 };

  constructor(readonly server: { host: string; port: number; domain: string }, readonly username: string, readonly password: string) {}

  async start(): Promise<void> {
    this.buffer = Buffer.alloc(0);
    const socket = connect({ host: this.server.host, port: this.server.port, localAddress: "127.0.0.1" });
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", () => resolve());
      socket.once("error", reject);
    });
    this.socket = socket;
    this.local = { address: socket.localAddress ?? "127.0.0.1", port: socket.localPort ?? 0 };
    socket.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      const framed = frameSipStream(this.buffer);
      this.buffer = Buffer.from(framed.rest);
      for (const text of framed.messages) this.onMessage(parseSipWire(text));
    });
    socket.on("error", () => undefined);
  }

  stop(): void {
    this.socket?.destroy();
  }

  waitFor(match: (message: SipMessage) => boolean, timeoutMs = 15_000, from = 0): Promise<SipMessage> {
    const existing = this.received.slice(from).find(match);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const waiter = { match, resolve: (message: SipMessage) => { clearTimeout(timer); resolve(message); } };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((entry) => entry !== waiter);
        reject(new Error("The caller timed out waiting for a SIP message."));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  private send(message: SipMessage) {
    this.socket!.write(serializeSip(message));
  }

  private via(branch = `z9hG4bK${randomToken(6)}`) {
    return `SIP/2.0/TCP ${this.local.address}:${this.local.port};branch=${branch};rport`;
  }

  private contact() {
    return `<sip:${this.username}@${this.local.address}:${this.local.port};transport=tcp>`;
  }

  private request(method: string, uri: string, fields: Array<[string, string]>, body = ""): SipMessage {
    const map = new Map<string, string[]>();
    for (const [name, value] of fields) map.set(name, [...(map.get(name) ?? []), value]);
    map.set("max-forwards", ["70"]);
    if (body) map.set("content-type", ["application/sdp"]);
    return { method, uri, headers: map, body };
  }

  private respond(request: SipMessage, status: number, reason: string, body = "") {
    const map = new Map<string, string[]>();
    map.set("via", headers(request, "via"));
    map.set("from", [header(request, "from") ?? ""]);
    const to = header(request, "to") ?? "";
    map.set("to", [headerParam(to, "tag") ? to : `${to};tag=${randomToken(4)}`]);
    map.set("call-id", [header(request, "call-id") ?? ""]);
    map.set("cseq", [header(request, "cseq") ?? ""]);
    map.set("contact", [this.contact()]);
    if (body) map.set("content-type", ["application/sdp"]);
    this.send({ status, reason, headers: map, body });
  }

  private onMessage(message: SipMessage) {
    this.received.push(message);
    if (message.method === "BYE" || message.method === "OPTIONS" || message.method === "NOTIFY" || message.method === "UPDATE") {
      this.respond(message, 200, "OK");
    } else if (message.method === "INVITE") {
      this.respond(message, 200, "OK", SDP);
    }
    for (const waiter of [...this.waiters]) {
      if (waiter.match(message)) {
        this.waiters = this.waiters.filter((entry) => entry !== waiter);
        waiter.resolve(message);
      }
    }
  }

  /** Sends a request; answers one 401/407 challenge with digest credentials. */
  private async authed(make: (auth?: [string, string]) => SipMessage): Promise<SipMessage> {
    const first = make();
    const mark = this.received.length;
    this.send(first);
    const branch = headerParam(header(first, "via"), "branch");
    const final = await this.waitFor((message) => !!message.status && message.status >= 200 && headerParam(header(message, "via"), "branch") === branch, 15_000, mark);
    if (final.status !== 401 && final.status !== 407) return final;
    if (first.method === "INVITE") this.ackNon2xx(first, final);
    const challenge = parseDigestChallenge(header(final, final.status === 401 ? "www-authenticate" : "proxy-authenticate"))!;
    const probe = make();
    const value = digestAuthorization({ challenge, method: probe.method!, uri: probe.uri!, username: this.username, password: this.password, nonceCount: 1 });
    const second = make([final.status === 401 ? "authorization" : "proxy-authorization", value]);
    this.send(second);
    const secondBranch = headerParam(header(second, "via"), "branch");
    if (second.method === "INVITE") return second; // the caller of invite() waits for the final answer itself
    return this.waitFor((message) => !!message.status && message.status >= 200 && headerParam(header(message, "via"), "branch") === secondBranch, 15_000, mark);
  }

  private ackNon2xx(invite: SipMessage, response: SipMessage) {
    this.send(this.request("ACK", invite.uri!, [
      ["via", header(invite, "via")!],
      ["from", header(invite, "from")!],
      ["to", header(response, "to")!],
      ["call-id", header(invite, "call-id")!],
      ["cseq", `${(header(invite, "cseq") ?? "1").split(" ")[0]} ACK`],
    ]));
  }

  async register(): Promise<SipMessage> {
    const callId = `${randomToken(8)}@caller`;
    const tag = randomToken(4);
    const aor = `sip:${this.username}@${this.server.domain}`;
    return this.authed((auth) =>
      this.request("REGISTER", `sip:${this.server.domain}`, [
        ["via", this.via()],
        ["from", `<${aor}>;tag=${tag}`],
        ["to", `<${aor}>`],
        ["call-id", callId],
        ["cseq", `${this.cseq++} REGISTER`],
        ["contact", this.contact()],
        ["expires", "300"],
        ...(auth ? [auth] : []),
      ]),
    );
  }

  /** Places a call; returns its identifiers once the authenticated INVITE is on the wire. */
  async invite(target: string): Promise<{ callId: string; invite: SipMessage }> {
    const callId = `${randomToken(8)}@caller`;
    const tag = randomToken(4);
    let cseq = this.cseq++;
    const uri = `sip:${target}@${this.server.domain}`;
    const sent = await this.authed((auth) => {
      if (auth) cseq = this.cseq++;
      return this.request("INVITE", uri, [
        ["via", this.via()],
        ["from", `<sip:${this.username}@${this.server.domain}>;tag=${tag}`],
        ["to", `<${uri}>`],
        ["call-id", callId],
        ["cseq", `${cseq} INVITE`],
        ["contact", this.contact()],
        ...(auth ? [auth] : []),
      ], SDP);
    });
    return { callId, invite: sent };
  }

  ack(invite: SipMessage, ok: SipMessage) {
    const target = addressUri(header(ok, "contact")) ?? invite.uri!;
    const routes = headers(ok, "record-route").reverse();
    this.send(this.request("ACK", target, [
      ["via", this.via()],
      ...routes.map((route): [string, string] => ["route", route]),
      ["from", header(invite, "from")!],
      ["to", header(ok, "to")!],
      ["call-id", header(invite, "call-id")!],
      ["cseq", `${(header(invite, "cseq") ?? "1").split(" ")[0]} ACK`],
    ]));
  }

  cancel(invite: SipMessage) {
    this.send(this.request("CANCEL", invite.uri!, [
      ["via", header(invite, "via")!],
      ["from", header(invite, "from")!],
      ["to", header(invite, "to")!],
      ["call-id", header(invite, "call-id")!],
      ["cseq", `${(header(invite, "cseq") ?? "1").split(" ")[0]} CANCEL`],
      ...(header(invite, "authorization") ? [["authorization", header(invite, "authorization")!] as [string, string]] : []),
    ]));
  }
}
