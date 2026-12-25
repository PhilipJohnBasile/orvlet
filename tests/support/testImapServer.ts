// An in-test IMAP4rev1 server for the account connector tests (specs/account-connectors.md):
// LOGIN (one accepted user name and password), EXAMINE (read only; SELECT is refused so a flag
// change can never happen), UID SEARCH TEXT, FETCH / UID FETCH with ENVELOPE, INTERNALDATE,
// RFC822.SIZE and BODY.PEEK[]<partial> sent as literals, LOGOUT. Plain TCP on 127.0.0.1. Knobs
// let a test make the server reject the login or answer a malformed FETCH. Every command line is
// recorded so a test can assert that no command could change the mailbox.
import { createServer, type Server, type Socket } from "node:net";
import { once } from "node:events";

export interface TestImapMessage {
  uid: number;
  from: { name: string; address: string };
  to: string;
  subject: string;
  /** RFC 3501 INTERNALDATE, for example `03-Oct-2026 09:00:00 +0000`. */
  internalDate: string;
  /** The full RFC 5322 message. */
  raw: string;
}

export interface TestImapServer {
  port: number;
  /** Every command line the client sent (literals shown as `{n}`), in order. */
  commands: string[];
  mailboxes: Map<string, TestImapMessage[]>;
  /** The next LOGIN answers `NO [AUTHENTICATIONFAILED]`. */
  rejectLogin: boolean;
  /** FETCH responses are sent broken (an unclosed list). */
  malformedFetch: boolean;
  close(): Promise<void>;
}

const quote = (value: string) => `"${value.replace(/[\\"]/gu, (char) => `\\${char}`)}"`;

function envelope(message: TestImapMessage): string {
  const [mailbox, host] = message.from.address.split("@");
  const from = `((${quote(message.from.name)} NIL ${quote(mailbox ?? "")} ${quote(host ?? "")}))`;
  const [toMailbox, toHost] = message.to.split("@");
  const to = `((NIL NIL ${quote(toMailbox ?? "")} ${quote(toHost ?? "")}))`;
  return `(${quote(message.internalDate)} ${quote(message.subject)} ${from} ${from} ${from} ${to} NIL NIL NIL ${quote(`<${message.uid}@fixture.test>`)})`;
}

/** The UIDs of a `1,3:5` set that exist, ascending. */
function uidSet(set: string, messages: readonly TestImapMessage[]): TestImapMessage[] {
  const wanted = new Set<number>();
  for (const part of set.split(",")) {
    const [low, high] = part.split(":").map((value) => (value === "*" ? Number.MAX_SAFE_INTEGER : Number(value)));
    for (const message of messages) if (message.uid >= low! && message.uid <= (high ?? low)!) wanted.add(message.uid);
  }
  return messages.filter((message) => wanted.has(message.uid));
}

export async function startTestImapServer(options: { username: string; password: string; mailboxes: Record<string, TestImapMessage[]> }): Promise<TestImapServer> {
  const commands: string[] = [];
  const mailboxes = new Map(Object.entries(options.mailboxes));
  const sockets = new Set<Socket>();
  const state: TestImapServer = {
    port: 0,
    commands,
    mailboxes,
    rejectLogin: false,
    malformedFetch: false,
    close: () => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };

  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    let buffer = Buffer.alloc(0);
    let pendingLine = "";
    let literalBytes = 0;
    let authenticated = false;
    let selected: TestImapMessage[] | null = null;
    const send = (data: string | Buffer) => socket.write(data);
    send("* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] Orvlet test IMAP ready\r\n");

    const fetchLine = (sequence: number, message: TestImapMessage, items: string): Buffer[] => {
      const size = Buffer.byteLength(message.raw, "utf8");
      const parts = [`UID ${message.uid}`, `INTERNALDATE ${quote(message.internalDate)}`, `RFC822.SIZE ${size}`, `ENVELOPE ${envelope(message)}`];
      if (state.malformedFetch) return [Buffer.from(`* ${sequence} FETCH (${parts.join(" ")}\r\n`)];
      const peek = /BODY\.PEEK\[\]<0\.(\d+)>/u.exec(items);
      if (!peek) return [Buffer.from(`* ${sequence} FETCH (${parts.join(" ")})\r\n`)];
      const body = Buffer.from(message.raw, "utf8").subarray(0, Number(peek[1]));
      return [Buffer.from(`* ${sequence} FETCH (${parts.join(" ")} BODY[]<0> {${body.length}}\r\n`), body, Buffer.from(")\r\n")];
    };

    const handle = (line: string) => {
      commands.push(line);
      const match = /^(\S+) (.+)$/u.exec(line);
      if (!match) return send("* BAD no tag\r\n");
      const [, tag, rest] = match as unknown as [string, string, string];
      const upper = rest.toUpperCase();
      if (upper === "CAPABILITY") return send(`* CAPABILITY IMAP4rev1 AUTH=PLAIN\r\n${tag} OK CAPABILITY completed\r\n`);
      if (upper === "LOGOUT") {
        send(`* BYE logging out\r\n${tag} OK LOGOUT completed\r\n`);
        socket.end();
        return;
      }
      if (upper.startsWith("LOGIN ")) {
        const args = [...rest.slice(6).matchAll(/"((?:[^"\\]|\\.)*)"/gu)].map((item) => item[1]!.replace(/\\(.)/gu, "$1"));
        if (state.rejectLogin || args[0] !== options.username || args[1] !== options.password) return send(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`);
        authenticated = true;
        return send(`${tag} OK LOGIN completed\r\n`);
      }
      if (!authenticated) return send(`${tag} BAD log in first\r\n`);
      if (upper.startsWith("SELECT ")) return send(`${tag} NO this test server is read only; use EXAMINE\r\n`);
      if (upper.startsWith("EXAMINE ")) {
        const name = /"((?:[^"\\]|\\.)*)"/u.exec(rest)?.[1] ?? rest.slice(8);
        const messages = mailboxes.get(name);
        if (!messages) return send(`${tag} NO [NONEXISTENT] no such mailbox\r\n`);
        selected = messages;
        return send(`* ${messages.length} EXISTS\r\n* OK [UIDVALIDITY 7] UIDs valid\r\n${tag} OK [READ-ONLY] EXAMINE completed\r\n`);
      }
      if (!selected) return send(`${tag} BAD examine a mailbox first\r\n`);
      if (upper.startsWith("UID SEARCH ")) {
        const query = (/TEXT "((?:[^"\\]|\\.)*)"/u.exec(rest)?.[1] ?? "").toLowerCase();
        const uids = selected.filter((message) => message.raw.toLowerCase().includes(query)).map((message) => message.uid);
        return send(`* SEARCH${uids.length ? ` ${uids.join(" ")}` : ""}\r\n${tag} OK SEARCH completed\r\n`);
      }
      const fetch = /^(UID )?FETCH (\S+) (.+)$/iu.exec(rest);
      if (fetch) {
        const byUid = Boolean(fetch[1]);
        const messages = byUid
          ? uidSet(fetch[2]!, selected)
          : (() => {
              const [low, high] = fetch[2]!.split(":").map(Number);
              return selected.slice(low! - 1, high ?? low);
            })();
        for (const message of messages) for (const chunk of fetchLine(selected.indexOf(message) + 1, message, fetch[3]!)) send(chunk);
        return send(`${tag} OK FETCH completed\r\n`);
      }
      return send(`${tag} BAD unsupported command\r\n`);
    };

    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (literalBytes > 0) {
          if (buffer.length < literalBytes) return;
          pendingLine += buffer.subarray(0, literalBytes).toString("utf8");
          buffer = buffer.subarray(literalBytes);
          literalBytes = 0;
          continue;
        }
        const end = buffer.indexOf("\r\n");
        if (end < 0) return;
        const line = buffer.subarray(0, end).toString("utf8");
        buffer = buffer.subarray(end + 2);
        const literal = /\{(\d+)\}$/u.exec(line);
        if (literal) {
          pendingLine += line.slice(0, literal.index);
          literalBytes = Number(literal[1]);
          send("+ go ahead\r\n");
          continue;
        }
        const full = pendingLine + line;
        pendingLine = "";
        handle(full);
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  state.port = (server.address() as { port: number }).port;
  return state;
}
