// A minimal RFC 6455 WebSocket server side for the fake Slack Socket Mode and Discord gateway
// (tests/messaging-channels-fakes.ts): unfragmented text frames, ping, close. Test-only.
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

export class FakeSocket {
  private buffer = Buffer.alloc(0);
  closed = false;
  closeCode: number | null = null;
  readonly received: unknown[] = [];
  onMessage: (value: unknown) => void = () => {};
  onClose: () => void = () => {};

  constructor(private readonly socket: Duplex) {
    socket.on("data", (chunk: Buffer) => this.read(chunk));
    socket.on("close", () => this.markClosed());
    socket.on("error", () => this.markClosed());
  }

  private markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    this.onClose();
  }

  send(value: unknown): void {
    if (this.closed) return;
    this.write(0x1, Buffer.from(typeof value === "string" ? value : JSON.stringify(value)));
  }

  /** A close frame with a code, then the TCP connection is ended. */
  close(code = 1000): void {
    if (this.closed) return;
    const payload = Buffer.alloc(2);
    payload.writeUInt16BE(code);
    this.write(0x8, payload);
    this.socket.end();
    this.markClosed();
  }

  /** Drops the TCP connection without a close frame. */
  destroy(): void {
    this.socket.destroy();
    this.markClosed();
  }

  private write(opcode: number, payload: Buffer): void {
    const length = payload.length;
    const header =
      length < 126
        ? Buffer.from([0x80 | opcode, length])
        : length < 65_536
          ? Buffer.from([0x80 | opcode, 126, length >> 8, length & 0xff])
          : (() => {
              const value = Buffer.alloc(10);
              value[0] = 0x80 | opcode;
              value[1] = 127;
              value.writeBigUInt64BE(BigInt(length), 2);
              return value;
            })();
    this.socket.write(Buffer.concat([header, payload]));
  }

  private read(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (this.buffer.length < 2) return;
      const opcode = this.buffer[0]! & 0x0f;
      const masked = (this.buffer[1]! & 0x80) !== 0;
      let length = this.buffer[1]! & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        length = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLength = masked ? 4 : 0;
      if (this.buffer.length < offset + maskLength + length) return;
      const mask = masked ? this.buffer.subarray(offset, offset + 4) : null;
      const payload = Buffer.from(this.buffer.subarray(offset + maskLength, offset + maskLength + length));
      if (mask) for (let index = 0; index < payload.length; index += 1) payload[index]! ^= mask[index % 4]!;
      this.buffer = this.buffer.subarray(offset + maskLength + length);
      if (opcode === 0x8) {
        this.closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        this.close(this.closeCode === 1005 ? 1000 : this.closeCode);
        return;
      }
      if (opcode === 0x9) {
        this.write(0xa, payload);
        continue;
      }
      if (opcode === 0x1) {
        const text = payload.toString("utf8");
        let value: unknown = text;
        try {
          value = JSON.parse(text);
        } catch {
          // Plain text.
        }
        this.received.push(value);
        this.onMessage(value);
      }
    }
  }
}

export function acceptWebSocket(request: IncomingMessage, socket: Duplex): FakeSocket {
  const key = String(request.headers["sec-websocket-key"] ?? "");
  const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  return new FakeSocket(socket);
}
