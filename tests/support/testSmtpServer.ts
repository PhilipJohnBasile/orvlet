// An in-test SMTP submission server for the account connector tests (specs/account-connectors.md):
// EHLO with AUTH PLAIN, MAIL FROM / RCPT TO / DATA with dot-unstuffing, QUIT, and a 535 answer for
// a wrong password. Plain TCP on 127.0.0.1. Every accepted message is kept with its envelope.
import { createServer, type Server, type Socket } from "node:net";
import { once } from "node:events";

export interface TestSmtpMessage {
  from: string;
  to: string[];
  /** The message as received, dot-stuffing removed. */
  data: string;
}

export interface TestSmtpServer {
  port: number;
  commands: string[];
  messages: TestSmtpMessage[];
  close(): Promise<void>;
}

export async function startTestSmtpServer(options: { username: string; password: string }): Promise<TestSmtpServer> {
  const commands: string[] = [];
  const messages: TestSmtpMessage[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    let buffer = "";
    let authenticated = false;
    let envelope: { from: string; to: string[] } | null = null;
    let data: string[] | null = null;
    const send = (line: string) => socket.write(`${line}\r\n`);
    send("220 fixture.test ESMTP Orvlet test server");
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      for (let end = buffer.indexOf("\r\n"); end >= 0; end = buffer.indexOf("\r\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data) {
          if (line === ".") {
            messages.push({ from: envelope!.from, to: envelope!.to, data: data.join("\r\n") });
            data = null;
            envelope = null;
            send("250 2.0.0 queued");
          } else {
            data.push(line.startsWith(".") ? line.slice(1) : line);
          }
          continue;
        }
        commands.push(line.startsWith("AUTH PLAIN ") ? "AUTH PLAIN [credentials]" : line);
        const upper = line.toUpperCase();
        if (upper.startsWith("EHLO ")) {
          socket.write("250-fixture.test\r\n250-AUTH PLAIN\r\n250 8BITMIME\r\n");
        } else if (upper.startsWith("AUTH PLAIN ")) {
          const [, user, password] = Buffer.from(line.slice(11), "base64").toString("utf8").split("\u0000");
          if (user === options.username && password === options.password) {
            authenticated = true;
            send("235 2.7.0 Authentication successful");
          } else {
            send("535 5.7.8 Authentication credentials invalid");
          }
        } else if (upper.startsWith("MAIL FROM:")) {
          if (!authenticated) send("530 5.7.0 Authentication required");
          else {
            envelope = { from: line.slice(10).replace(/[<>]/gu, ""), to: [] };
            send("250 2.1.0 OK");
          }
        } else if (upper.startsWith("RCPT TO:")) {
          envelope?.to.push(line.slice(8).replace(/[<>]/gu, ""));
          send(envelope ? "250 2.1.5 OK" : "503 5.5.1 MAIL first");
        } else if (upper === "DATA") {
          if (!envelope || envelope.to.length === 0) send("503 5.5.1 RCPT first");
          else {
            data = [];
            send("354 End data with <CR><LF>.<CR><LF>");
          }
        } else if (upper === "QUIT") {
          send("221 2.0.0 Bye");
          socket.end();
        } else {
          send("502 5.5.2 Command not implemented");
        }
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: (server.address() as { port: number }).port,
    commands,
    messages,
    close: () => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}
