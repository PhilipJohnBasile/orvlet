// A minimal RFC 6455 WebSocket server endpoint for the loopback ACP transport
// (specs/client-protocol-extensions.md, row 1816). It accepts one upgraded HTTP request and exchanges
// text messages: no extensions, no sub-protocols, no binary frames. The CLI bundle carries no
// WebSocket server dependency, and the protocol needs nothing more.
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
export const WS_MAX_MESSAGE_BYTES = 8 * 1024 * 1024;

export interface WebSocketPeer {
  send(text: string): void;
  close(code?: number, reason?: string): void;
  readonly closed: boolean;
  onMessage(listener: (text: string) => void): void;
  onClose(listener: () => void): void;
}

/** Why an upgrade request is refused, as an HTTP status; undefined when it is acceptable. */
export function upgradeRefusal(request: IncomingMessage): { status: number; reason: string } | undefined {
  const upgrade = String(request.headers.upgrade ?? "").toLowerCase();
  const connection = String(request.headers.connection ?? "").toLowerCase();
  if (upgrade !== "websocket" || !connection.split(",").map((token) => token.trim()).includes("upgrade"))
    return { status: 400, reason: "Not a WebSocket upgrade." };
  if (request.headers["sec-websocket-version"] !== "13") return { status: 426, reason: "Unsupported WebSocket version." };
  const key = request.headers["sec-websocket-key"];
  if (typeof key !== "string" || Buffer.from(key, "base64").length !== 16) return { status: 400, reason: "Bad Sec-WebSocket-Key." };
  return undefined;
}

export function writeHttpError(socket: Duplex, status: number, reason: string, body = "", headers: Record<string, string> = {}): void {
  const text = body || JSON.stringify({ error: reason });
  const lines = [
    `HTTP/1.1 ${status} ${reason}`,
    "Connection: close",
    "Content-Type: application/json",
    `Content-Length: ${Buffer.byteLength(text)}`,
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
    "",
    text,
  ];
  socket.end(lines.join("\r\n"));
}

/** Completes the handshake of a request `upgradeRefusal` accepted and returns the peer. */
export function acceptWebSocket(request: IncomingMessage, socket: Duplex, head: Buffer): WebSocketPeer {
  const key = request.headers["sec-websocket-key"] as string;
  const accept = createHash("sha1").update(`${key}${GUID}`).digest("base64");
  socket.write(
    ["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, "", ""].join("\r\n"),
  );
  let closed = false;
  const messageListeners: Array<(text: string) => void> = [];
  const closeListeners: Array<() => void> = [];
  let buffer: Buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
  let fragments: Buffer[] = [];
  let fragmentBytes = 0;

  const frame = (opcode: number, payload: Buffer): Buffer => {
    const length = payload.length;
    const header =
      length < 126
        ? Buffer.from([0x80 | opcode, length])
        : length < 65_536
          ? Buffer.from([0x80 | opcode, 126, length >> 8, length & 0xff])
          : (() => {
              const bytes = Buffer.alloc(10);
              bytes[0] = 0x80 | opcode;
              bytes[1] = 127;
              bytes.writeBigUInt64BE(BigInt(length), 2);
              return bytes;
            })();
    return Buffer.concat([header, payload]);
  };
  const finish = () => {
    if (closed) return;
    closed = true;
    for (const listener of closeListeners) listener();
  };
  const close = (code = 1000, reason = "") => {
    if (closed) return;
    const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
    payload.writeUInt16BE(code, 0);
    payload.write(reason, 2);
    try {
      socket.end(frame(0x8, payload));
    } catch {
      socket.destroy();
    }
    finish();
  };

  const parse = () => {
    for (;;) {
      if (closed || buffer.length < 2) return;
      const first = buffer[0]!;
      const second = buffer[1]!;
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        const big = buffer.readBigUInt64BE(2);
        if (big > BigInt(WS_MAX_MESSAGE_BYTES)) return close(1009, "Message too big");
        length = Number(big);
        offset = 10;
      }
      if ((first & 0x70) !== 0) return close(1002, "Reserved bits");
      if (!masked) return close(1002, "Client frames must be masked");
      if (length > WS_MAX_MESSAGE_BYTES) return close(1009, "Message too big");
      if (buffer.length < offset + 4 + length) return;
      const mask = buffer.subarray(offset, offset + 4);
      const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
      for (let index = 0; index < payload.length; index += 1) payload[index] = payload[index]! ^ mask[index % 4]!;
      buffer = buffer.subarray(offset + 4 + length);

      if (opcode >= 0x8) {
        if (!fin || length > 125) return close(1002, "Bad control frame");
        if (opcode === 0x8) return close(1000);
        if (opcode === 0x9) socket.write(frame(0xa, payload));
        continue;
      }
      if (opcode === 0x2) return close(1003, "Binary frames are not supported");
      if (opcode !== 0x0 && opcode !== 0x1) return close(1002, "Unknown opcode");
      if (opcode === 0x1 && fragments.length > 0) return close(1002, "Unexpected new message");
      if (opcode === 0x0 && fragments.length === 0) return close(1002, "Unexpected continuation");
      fragmentBytes += payload.length;
      if (fragmentBytes > WS_MAX_MESSAGE_BYTES) return close(1009, "Message too big");
      fragments.push(payload);
      if (!fin) continue;
      const message = Buffer.concat(fragments);
      fragments = [];
      fragmentBytes = 0;
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(message);
      } catch {
        return close(1007, "Invalid UTF-8");
      }
      for (const listener of messageListeners) listener(text);
    }
  };

  socket.on("data", (chunk: Buffer) => {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    parse();
  });
  socket.on("error", finish);
  socket.on("close", finish);
  if (buffer.length > 0) parse();

  return {
    send(text) {
      if (closed) return;
      socket.write(frame(0x1, Buffer.from(text, "utf8")));
    },
    close,
    get closed() {
      return closed;
    },
    onMessage: (listener) => void messageListeners.push(listener),
    onClose: (listener) => void closeListeners.push(listener),
  };
}
