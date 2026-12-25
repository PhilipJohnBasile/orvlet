// A read-only IMAP4rev1 client for the account connectors (specs/account-connectors.md): login,
// EXAMINE (never SELECT, so no flag changes), UID SEARCH and UID FETCH with BODY.PEEK. One command
// at a time; every response is bounded and parsed strictly; nothing is retried.
import type { Socket } from "node:net";
import { accountError, AccountConnectorError } from "./accountErrors.js";
import { encodeMailboxName, imapArgument, ImapProtocolError, ImapResponseReader, responseCode, type ImapResponse } from "./imapProtocol.js";
import { parseFetch, type ImapFetchItem } from "./imapEnvelope.js";
import { openMailSocket, upgradeToTls, type MailSocketOptions } from "./mailSocket.js";

export interface ImapLogin extends MailSocketOptions {
  username: string;
  password: string;
}

export interface ImapMailboxStatus {
  exists: number;
  uidValidity: number;
}

type CommandPart = string | { literal: Buffer };

export class ImapSession {
  private socket: Socket;
  private readonly reader = new ImapResponseReader();
  private readonly queue: ImapResponse[] = [];
  private failure: Error | null = null;
  private wake: (() => void) | null = null;
  private tagCounter = 0;
  private capabilities = new Set<string>();
  private closed = false;

  private constructor(socket: Socket, private readonly options: ImapLogin) {
    this.socket = socket;
    this.attach(socket);
  }

  /** Connects, upgrades with STARTTLS when asked, and logs in. */
  static async open(options: ImapLogin): Promise<ImapSession> {
    const socket = await openMailSocket(options);
    const session = new ImapSession(socket, options);
    try {
      await session.start();
      return session;
    } catch (error) {
      session.close();
      throw error;
    }
  }

  private attach(socket: Socket): void {
    socket.on("data", (chunk: Buffer) => {
      try {
        this.reader.push(chunk);
        for (let response = this.reader.next(); response; response = this.reader.next()) this.queue.push(response);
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

  private async nextResponse(): Promise<ImapResponse> {
    for (;;) {
      const response = this.queue.shift();
      if (response) return response;
      if (this.failure) throw mapFailure(this.failure);
      await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }

  private async start(): Promise<void> {
    const greeting = await this.nextResponse();
    if (greeting.tag !== "*" || (greeting.tokens[0] !== "OK" && greeting.tokens[0] !== "PREAUTH")) {
      throw accountError("network", "The mail server refused the connection.");
    }
    this.readCapabilities(greeting);
    if (this.options.security === "starttls") {
      if (this.capabilities.size === 0) await this.command(["CAPABILITY"]);
      if (!this.capabilities.has("STARTTLS")) throw accountError("network", "The mail server does not offer STARTTLS; choose TLS or another port.");
      await this.command(["STARTTLS"]);
      if (this.queue.length > 0) throw accountError("malformed", "The mail server sent data before the TLS upgrade.");
      this.socket.removeAllListeners("data");
      this.socket.removeAllListeners("close");
      this.socket.removeAllListeners("error");
      this.socket = await upgradeToTls(this.socket, this.options);
      this.attach(this.socket);
      this.capabilities.clear();
    }
    if (greeting.tokens[0] === "PREAUTH") return;
    if (this.capabilities.size === 0) await this.command(["CAPABILITY"]);
    if (this.capabilities.has("LOGINDISABLED")) {
      if (!this.capabilities.has("AUTH=PLAIN")) throw accountError("auth", "The mail server does not allow a password login over this connection.");
      const token = Buffer.from(`\u0000${this.options.username}\u0000${this.options.password}`, "utf8").toString("base64");
      await this.command(["AUTHENTICATE PLAIN"], token);
      return;
    }
    await this.command(["LOGIN ", imapArgument(this.options.username), " ", imapArgument(this.options.password)]);
  }

  private readCapabilities(response: ImapResponse): void {
    const code = responseCode(response);
    if (code?.toUpperCase().startsWith("CAPABILITY ")) {
      for (const name of code.split(" ").slice(1)) this.capabilities.add(name.toUpperCase());
    }
  }

  /**
   * Sends one command and returns its untagged responses. A literal waits for the server's
   * continuation; `continuation` answers one `+` (AUTHENTICATE). A tagged NO or BAD throws.
   */
  private async command(parts: CommandPart[], continuation?: string): Promise<ImapResponse[]> {
    if (this.closed) throw accountError("network", "The mail connection is closed.");
    const tag = `a${++this.tagCounter}`;
    let line = `${tag} `;
    for (const part of parts) {
      if (typeof part === "string") {
        line += part;
        continue;
      }
      this.socket.write(`${line}{${part.literal.length}}\r\n`);
      line = "";
      const ready = await this.nextResponse();
      if (ready.tag !== "+") throw accountError("malformed", "The mail server did not accept a literal.");
      this.socket.write(part.literal);
    }
    this.socket.write(`${line}\r\n`);
    const untagged: ImapResponse[] = [];
    for (;;) {
      const response = await this.nextResponse();
      if (response.tag === "+") {
        if (continuation === undefined) throw accountError("malformed", "The mail server asked for unexpected input.");
        this.socket.write(`${continuation}\r\n`);
        continuation = undefined;
        continue;
      }
      if (response.tag === "*") {
        if (response.tokens[0] === "CAPABILITY") for (const name of response.tokens.slice(1)) this.capabilities.add(String(name).toUpperCase());
        if (response.tokens[0] === "BYE" && parts[0] !== "LOGOUT") throw accountError("network", "The mail server ended the session.");
        untagged.push(response);
        continue;
      }
      if (response.tag !== tag) throw accountError("malformed", "The mail server answered a command it was not sent.");
      this.readCapabilities(response);
      const status = response.tokens[0];
      if (status === "OK") return untagged;
      throw failureFor(String(parts[0]), status, responseCode(response), response.text);
    }
  }

  async examine(mailbox: string): Promise<ImapMailboxStatus> {
    const untagged = await this.command(["EXAMINE ", imapArgument(encodeMailboxName(mailbox))]);
    let exists = -1;
    let uidValidity = 0;
    for (const response of untagged) {
      if (response.tokens[1] === "EXISTS") exists = Number(response.tokens[0]);
      const code = responseCode(response);
      if (code?.toUpperCase().startsWith("UIDVALIDITY ")) uidValidity = Number(code.split(" ")[1]);
    }
    if (!Number.isSafeInteger(exists) || exists < 0 || !Number.isSafeInteger(uidValidity) || uidValidity <= 0) {
      throw accountError("malformed", "The mail server did not report the mailbox size and UIDVALIDITY.");
    }
    return { exists, uidValidity };
  }

  /** UIDs of messages whose header or text contains `query`, ascending. */
  async searchText(query: string): Promise<number[]> {
    const argument = imapArgument(query);
    const charset = typeof argument === "string" ? [] : ["CHARSET UTF-8 "];
    const untagged = await this.command(["UID SEARCH ", ...charset, "TEXT ", argument]);
    const uids: number[] = [];
    for (const response of untagged) {
      if (response.tokens[0] !== "SEARCH") continue;
      for (const token of response.tokens.slice(1)) {
        const uid = Number(token);
        if (!Number.isSafeInteger(uid) || uid <= 0) throw accountError("malformed", "The mail server sent an invalid search result.");
        uids.push(uid);
      }
    }
    return uids.sort((left, right) => left - right);
  }

  /** The newest `limit` messages by sequence number (the mailbox's arrival order). */
  async newest(status: ImapMailboxStatus, limit: number): Promise<ImapFetchItem[]> {
    if (status.exists === 0) return [];
    const first = Math.max(1, status.exists - limit + 1);
    return await this.fetch(`FETCH ${first}:${status.exists}`, "(UID INTERNALDATE RFC822.SIZE ENVELOPE)");
  }

  async summaries(uids: readonly number[]): Promise<ImapFetchItem[]> {
    if (uids.length === 0) return [];
    return await this.fetch(`UID FETCH ${uids.join(",")}`, "(UID INTERNALDATE RFC822.SIZE ENVELOPE)");
  }

  /** One message's first `maxBytes` bytes, read with BODY.PEEK so its flags never change. */
  async message(uid: number, maxBytes: number): Promise<ImapFetchItem | null> {
    const items = await this.fetch(`UID FETCH ${uid}`, `(UID INTERNALDATE RFC822.SIZE ENVELOPE BODY.PEEK[]<0.${maxBytes}>)`);
    return items.find((item) => item.uid === uid) ?? null;
  }

  private async fetch(command: string, items: string): Promise<ImapFetchItem[]> {
    const untagged = await this.command([`${command} ${items}`]);
    const fetched: ImapFetchItem[] = [];
    for (const response of untagged) {
      const item = parseFetch(response.tokens);
      if (item) fetched.push(item);
    }
    return fetched;
  }

  async logout(): Promise<void> {
    try {
      await this.command(["LOGOUT"]);
    } catch {
      // Logging out is best effort; the connection is closed either way.
    }
    this.close();
  }

  close(): void {
    this.closed = true;
    this.socket.destroy();
  }
}

function failureFor(command: string, status: unknown, code: string | null, text: string): AccountConnectorError {
  const upper = (code ?? "").toUpperCase();
  if (command.startsWith("LOGIN") || command.startsWith("AUTHENTICATE") || upper.startsWith("AUTHENTICATIONFAILED") || upper.startsWith("AUTHORIZATIONFAILED")) {
    return accountError("auth", "The mail server rejected the saved user name or password.");
  }
  if (upper.startsWith("NONEXISTENT") || (command.startsWith("EXAMINE") && status === "NO")) {
    return accountError("notFound", "The mail server has no such mailbox.");
  }
  if (status === "BAD") return accountError("malformed", `The mail server refused the request as malformed: ${text.slice(0, 200)}`);
  return accountError("network", `The mail server refused the request: ${text.slice(0, 200)}`);
}

function mapFailure(error: Error): Error {
  if (error instanceof AccountConnectorError) return error;
  if (error instanceof ImapProtocolError) return accountError("malformed", error.message);
  return error;
}
