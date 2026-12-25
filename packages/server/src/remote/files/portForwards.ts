/**
 * SSH port forwards over a connected ssh2 client (specs/remote-files.md, "Port forwarding"):
 * local (127.0.0.1 listener → destination reached from the server), remote (server port →
 * destination reached from this Mac) and dynamic (SOCKS5 CONNECT on 127.0.0.1).
 */
import { randomUUID } from "node:crypto";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { Client as SSHClient } from "ssh2";
import type { PortForwardRequest, PortForwardView } from "@orvlet/shared";

export interface ActivePortForward {
  view: PortForwardView;
  stop(): Promise<void>;
}

function forwardOut(client: SSHClient, host: string, port: number): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    client.forwardOut("127.0.0.1", 0, host, port, (error, stream) => (error ? reject(error) : resolve(stream)));
  });
}

function pipeCounted(a: Duplex, b: Duplex, view: PortForwardView, onChange: () => void, sockets: Set<Duplex>): void {
  view.openConnections += 1;
  view.totalConnections += 1;
  sockets.add(a);
  sockets.add(b);
  a.on("data", (chunk: Buffer) => {
    view.bytesOut += chunk.length;
  });
  b.on("data", (chunk: Buffer) => {
    view.bytesIn += chunk.length;
  });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    view.openConnections = Math.max(0, view.openConnections - 1);
    sockets.delete(a);
    sockets.delete(b);
    a.destroy();
    b.destroy();
    onChange();
  };
  a.on("close", close).on("error", close);
  b.on("close", close).on("error", close);
  a.pipe(b);
  b.pipe(a);
  onChange();
}

function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve((server.address() as { port: number }).port);
    });
  });
}

/** Reads a SOCKS5 CONNECT request; answers the greeting with "no authentication". */
async function readSocksRequest(socket: Socket): Promise<{ host: string; port: number }> {
  let buffer = Buffer.alloc(0);
  const need = (length: number) =>
    new Promise<void>((resolve, reject) => {
      const check = () => {
        if (buffer.length >= length) {
          socket.off("data", onData);
          socket.off("close", onClose);
          resolve();
        }
      };
      const onData = (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        check();
      };
      const onClose = () => reject(new Error("SOCKS client closed"));
      socket.on("data", onData);
      socket.on("close", onClose);
      check();
    });
  await need(2);
  if (buffer[0] !== 5) throw new Error("Not a SOCKS5 client");
  const methods = buffer[1]!;
  await need(2 + methods);
  if (!buffer.subarray(2, 2 + methods).includes(0)) {
    socket.write(Buffer.from([5, 0xff]));
    throw new Error("SOCKS client offered no supported authentication method");
  }
  socket.write(Buffer.from([5, 0]));
  buffer = buffer.subarray(2 + methods);
  await need(4);
  if (buffer[1] !== 1) {
    socket.write(Buffer.from([5, 7, 0, 1, 0, 0, 0, 0, 0, 0]));
    throw new Error("Only SOCKS5 CONNECT is supported");
  }
  const type = buffer[3];
  let host: string;
  let offset: number;
  if (type === 1) {
    await need(10);
    host = [...buffer.subarray(4, 8)].join(".");
    offset = 8;
  } else if (type === 3) {
    await need(5);
    const length = buffer[4]!;
    await need(5 + length + 2);
    host = buffer.subarray(5, 5 + length).toString("utf8");
    offset = 5 + length;
  } else if (type === 4) {
    await need(22);
    const parts: string[] = [];
    for (let index = 0; index < 8; index += 1) parts.push(buffer.readUInt16BE(4 + index * 2).toString(16));
    host = parts.join(":");
    offset = 20;
  } else {
    socket.write(Buffer.from([5, 8, 0, 1, 0, 0, 0, 0, 0, 0]));
    throw new Error("Unsupported SOCKS address type");
  }
  const port = buffer.readUInt16BE(offset);
  const rest = buffer.subarray(offset + 2);
  if (rest.length > 0) socket.unshift(rest);
  return { host, port };
}

export async function startPortForward(
  client: SSHClient,
  request: PortForwardRequest,
  onChange: () => void,
): Promise<ActivePortForward> {
  const view: PortForwardView = {
    id: randomUUID(),
    sessionId: request.sessionId,
    kind: request.kind,
    bindAddress: request.kind === "remote" ? "127.0.0.1 (server)" : "127.0.0.1",
    bindPort: request.bindPort,
    ...(request.destinationHost ? { destinationHost: request.destinationHost } : {}),
    ...(request.destinationPort ? { destinationPort: request.destinationPort } : {}),
    state: "active",
    openConnections: 0,
    totalConnections: 0,
    bytesIn: 0,
    bytesOut: 0,
  };
  const sockets = new Set<Duplex>();
  const destroyAll = () => {
    for (const socket of sockets) socket.destroy();
    sockets.clear();
  };

  if (request.kind === "local" || request.kind === "dynamic") {
    if (request.kind === "local" && (!request.destinationHost || !request.destinationPort)) {
      throw new Error("A local forward needs a destination host and port.");
    }
    const server = createServer((socket) => {
      void (async () => {
        try {
          let host = request.destinationHost!;
          let port = request.destinationPort!;
          if (request.kind === "dynamic") {
            ({ host, port } = await readSocksRequest(socket));
          }
          const channel = await forwardOut(client, host, port);
          if (request.kind === "dynamic") {
            socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          }
          pipeCounted(socket, channel, view, onChange, sockets);
        } catch (error) {
          if (request.kind === "dynamic" && !socket.destroyed) {
            socket.end(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0]));
          } else {
            socket.destroy();
          }
          view.error = error instanceof Error ? error.message : String(error);
          onChange();
        }
      })();
    });
    view.bindPort = await listen(server, request.bindPort);
    return {
      view,
      stop: async () => {
        if (view.state === "stopped") return;
        view.state = "stopped";
        destroyAll();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        onChange();
      },
    };
  }

  // Remote forward: the server listens; connections arrive as "tcp connection" events.
  if (!request.destinationHost || !request.destinationPort) {
    throw new Error("A remote forward needs a destination host and port on this side.");
  }
  const boundPort = await new Promise<number>((resolve, reject) => {
    client.forwardIn("127.0.0.1", request.bindPort, (error, port) => (error ? reject(new Error(`The server refused the remote forward: ${error.message}`)) : resolve(port || request.bindPort)));
  });
  view.bindPort = boundPort;
  const onTcpConnection = (details: { destPort: number }, accept: () => Duplex, reject: () => void) => {
    if (details.destPort !== boundPort || view.state !== "active") {
      return;
    }
    const channel = accept();
    const socket = createConnection({ host: request.destinationHost!, port: request.destinationPort! });
    socket.once("error", (error) => {
      view.error = error.message;
      channel.destroy();
      onChange();
    });
    socket.once("connect", () => pipeCounted(channel, socket, view, onChange, sockets));
    void reject;
  };
  client.on("tcp connection", onTcpConnection as never);
  return {
    view,
    stop: async () => {
      if (view.state === "stopped") return;
      view.state = "stopped";
      client.off("tcp connection", onTcpConnection as never);
      destroyAll();
      // A dropped connection has no listener left to cancel and may never answer.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2_000);
        try {
          client.unforwardIn("127.0.0.1", boundPort, () => {
            clearTimeout(timer);
            resolve();
          });
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
      onChange();
    },
  };
}
