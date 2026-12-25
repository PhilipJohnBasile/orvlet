// An SMTP submission client for the account connectors (specs/account-connectors.md): EHLO,
// STARTTLS when asked, AUTH PLAIN, one message with dot-stuffing, QUIT. One message per
// connection; every answer is bounded and parsed strictly; nothing is retried.
import { createHash, randomUUID } from "node:crypto";
import type { Socket } from "node:net";
import { accountError, AccountConnectorError } from "./accountErrors.js";
import { openMailSocket, upgradeToTls, type MailSocketOptions } from "./mailSocket.js";

export interface SmtpLogin extends MailSocketOptions {
  username: string;
  password: string;
}

export interface OutgoingMail {
  from: string;
  to: readonly string[];
  cc: readonly string[];
  subject: string;
  /** Plain text; sent as UTF-8 in base64. */
  body: string;
  /** Optional stable key used to derive a deterministic RFC 5322 Message-ID. */
  idempotencyKey?: string;
}

export interface SmtpSendResult {
  messageId: string;
  accepted: string[];
}

interface SmtpReply {
  code: number;
  lines: string[];
}

const MAX_REPLY_BYTES = 64 * 1024;
const MAX_REPLY_LINES = 200;

/** Reads complete SMTP replies (`250-…` continuation lines end with `250 …`). */
class SmtpReplyReader {
  private buffer = "";
  private lines: string[] = [];

  push(chunk: Buffer): void {
    this.buffer += chunk.toString("latin1");
    if (this.buffer.length > MAX_REPLY_BYTES) throw accountError("malformed", "The mail server sent a reply larger than Orvlet accepts.");
  }

  next(): SmtpReply | null {
    for (;;) {
      const end = this.buffer.indexOf("\r\n");
      if (end < 0) return null;
      const line = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 2);
      const match = /^(\d{3})([ -])(.*)$/u.exec(line);
      if (!match) throw accountError("malformed", "The mail server sent a reply Orvlet cannot read.");
      this.lines.push(match[3]!);
      if (this.lines.length > MAX_REPLY_LINES) throw accountError("malformed", "The mail server sent too many reply lines.");
      if (match[2] === " ") {
        const reply = { code: Number(match[1]), lines: this.lines };
        this.lines = [];
        return reply;
      }
    }
  }
}

function encodeHeaderWord(value: string): string {
  if (/^[\t -~]*$/u.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

function base64Lines(text: string): string {
  const encoded = Buffer.from(text, "utf8").toString("base64");
  const lines: string[] = [];
  for (let index = 0; index < encoded.length; index += 76) lines.push(encoded.slice(index, index + 76));
  return lines.join("\r\n");
}

function headerAddress(address: string): string {
  if (!/^[!-~]+$/u.test(address)) throw accountError("invalid", "An address must be plain ASCII.");
  return address;
}

/** The RFC 5322 message, CRLF-terminated, and its Message-ID. */
export function buildMailMessage(mail: OutgoingMail, now: Date = new Date()): { raw: string; messageId: string } {
  const domain = mail.from.split("@")[1] || "orvlet.local";
  const localId = mail.idempotencyKey
    ? `pw-${createHash("sha256").update(mail.idempotencyKey).digest("hex").slice(0, 32)}`
    : randomUUID();
  const messageId = `<${localId}@${domain}>`;
  const headers = [
    `From: ${headerAddress(mail.from)}`,
    `To: ${mail.to.map(headerAddress).join(", ")}`,
    ...(mail.cc.length > 0 ? [`Cc: ${mail.cc.map(headerAddress).join(", ")}`] : []),
    `Subject: ${encodeHeaderWord(mail.subject)}`,
    `Date: ${now.toUTCString().replace(/GMT$/u, "+0000")}`,
    `Message-ID: ${messageId}`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="utf-8"',
    "Content-Transfer-Encoding: base64",
    "X-Mailer: Orvlet account connector",
  ];
  const raw = `${headers.join("\r\n")}\r\n\r\n${base64Lines(mail.body)}\r\n`;
  return { raw, messageId };
}

/** DATA payload: every line that starts with a period gets one more (RFC 5321 §4.5.2). */
export function dotStuff(raw: string): string {
  return raw.split("\r\n").map((line) => (line.startsWith(".") ? `.${line}` : line)).join("\r\n");
}

class SmtpSession {
  private socket: Socket;
  private readonly reader = new SmtpReplyReader();
  private readonly queue: SmtpReply[] = [];
  private failure: Error | null = null;
  private wake: (() => void) | null = null;
  private extensions = new Set<string>();

  constructor(socket: Socket, private readonly options: SmtpLogin) {
    this.socket = socket;
    this.attach(socket);
  }

  private attach(socket: Socket): void {
    socket.on("data", (chunk: Buffer) => {
      try {
        this.reader.push(chunk);
        for (let reply = this.reader.next(); reply; reply = this.reader.next()) this.queue.push(reply);
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
      }
      this.notify();
    });
    socket.on("error", (error) => this.fail(error));
    socket.on("close", () => this.fail(accountError("network", "The mail server closed the connection.")));
    this.options.signal.addEventListener("abort", () => {
      this.fail(this.options.signal.reason instanceof Error ? this.options.signal.reason : new Error("aborted"));
      socket.destroy();
    }, { once: true });
  }

  private fail(error: Error): void {
    if (!this.failure) this.failure = error;
    this.notify();
  }

  private notify(): void {
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }

  private async reply(): Promise<SmtpReply> {
    for (;;) {
      const reply = this.queue.shift();
      if (reply) return reply;
      if (this.failure) throw this.failure;
      await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }

  private async command(line: string, expected: readonly number[], what: string): Promise<SmtpReply> {
    this.socket.write(`${line}\r\n`);
    const reply = await this.reply();
    if (!expected.includes(reply.code)) throw failureFor(what, reply);
    return reply;
  }

  private async ehlo(): Promise<void> {
    const reply = await this.command("EHLO orvlet.local", [250], "EHLO");
    this.extensions = new Set(reply.lines.slice(1).map((line) => line.trim().toUpperCase()));
  }

  async start(): Promise<void> {
    const greeting = await this.reply();
    if (greeting.code !== 220) throw accountError("network", `The mail server refused the connection: ${greeting.lines.join(" ").slice(0, 200)}`);
    await this.ehlo();
    if (this.options.security === "starttls") {
      if (!this.extensions.has("STARTTLS")) throw accountError("network", "The mail server does not offer STARTTLS; choose TLS or another port.");
      await this.command("STARTTLS", [220], "STARTTLS");
      if (this.queue.length > 0) throw accountError("malformed", "The mail server sent data before the TLS upgrade.");
      this.socket.removeAllListeners("data");
      this.socket.removeAllListeners("close");
      this.socket.removeAllListeners("error");
      this.socket = await upgradeToTls(this.socket, this.options);
      this.attach(this.socket);
      await this.ehlo();
    }
    const auth = [...this.extensions].find((extension) => extension.startsWith("AUTH ") || extension.startsWith("AUTH="));
    const mechanisms = auth ? auth.slice(5).split(/[ =]/u) : [];
    if (mechanisms.includes("PLAIN") || mechanisms.length === 0) {
      const token = Buffer.from(`\u0000${this.options.username}\u0000${this.options.password}`, "utf8").toString("base64");
      await this.command(`AUTH PLAIN ${token}`, [235], "AUTH");
      return;
    }
    if (mechanisms.includes("LOGIN")) {
      await this.command("AUTH LOGIN", [334], "AUTH");
      await this.command(Buffer.from(this.options.username, "utf8").toString("base64"), [334], "AUTH");
      await this.command(Buffer.from(this.options.password, "utf8").toString("base64"), [235], "AUTH");
      return;
    }
    throw accountError("auth", "The mail server offers no password login Orvlet supports (PLAIN or LOGIN).");
  }

  async send(mail: OutgoingMail): Promise<SmtpSendResult> {
    const { raw, messageId } = buildMailMessage(mail);
    await this.command(`MAIL FROM:<${headerAddress(mail.from)}>`, [250], "MAIL FROM");
    const accepted: string[] = [];
    for (const recipient of [...mail.to, ...mail.cc]) {
      await this.command(`RCPT TO:<${headerAddress(recipient)}>`, [250, 251], "RCPT TO");
      accepted.push(recipient);
    }
    await this.command("DATA", [354], "DATA");
    this.socket.write(`${dotStuff(raw)}.\r\n`);
    let reply: SmtpReply;
    try {
      reply = await this.reply();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw accountError("network", `The mail server connection ended after the message body was sent, so delivery could not be confirmed: ${detail}`, { outcomeUncertain: true });
    }
    if (reply.code !== 250) throw failureFor("message", reply, false);
    return { messageId, accepted };
  }

  async quit(): Promise<void> {
    try {
      this.socket.write("QUIT\r\n");
      await this.reply();
    } catch {
      // Best effort; the connection closes either way.
    }
    this.socket.destroy();
  }

  close(): void {
    this.socket.destroy();
  }
}

function failureFor(what: string, reply: SmtpReply, outcomeUncertain = false): AccountConnectorError {
  const text = reply.lines.join(" ").slice(0, 200);
  if (what === "AUTH" || reply.code === 535 || reply.code === 534 || reply.code === 530) {
    return accountError("auth", "The mail server rejected the saved user name or password.", { outcomeUncertain: false });
  }
  if (what === "RCPT TO" && reply.code >= 500) return accountError("resource", `The mail server refused a recipient: ${text}`, { outcomeUncertain: false });
  if (reply.code === 500 || reply.code === 501 || reply.code === 502 || reply.code === 503) {
    return accountError("malformed", `The mail server refused the request as malformed: ${text}`, { outcomeUncertain });
  }
  return accountError("network", `The mail server refused ${what}: ${text}`, { outcomeUncertain });
}

/** Connects, logs in, sends one message and quits. */
export async function smtpSend(options: SmtpLogin, mail: OutgoingMail): Promise<SmtpSendResult> {
  const socket = await openMailSocket(options);
  const session = new SmtpSession(socket, options);
  try {
    await session.start();
    const result = await session.send(mail);
    await session.quit();
    return result;
  } catch (error) {
    session.close();
    throw error;
  }
}
