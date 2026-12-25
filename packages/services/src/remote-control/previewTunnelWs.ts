/**
 * Minimal, zero-dependency RFC 6455 server WebSocket handshake and frame codec for the
 * local-first loopback preview tunnel (specs/preview-loopback-tunnel.md).
 */
import { createHash } from "node:crypto";
import { STATUS_CODES, type IncomingHttpHeaders } from "node:http";
import type { Duplex } from "node:stream";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_FRAME_PAYLOAD_BYTES = 16 * 1024 * 1024;
const MAX_CONTROL_PAYLOAD_BYTES = 125;

export const WS_OPCODE_CONTINUATION = 0x0;
export const WS_OPCODE_TEXT = 0x1;
export const WS_OPCODE_BINARY = 0x2;
export const WS_OPCODE_CLOSE = 0x8;
export const WS_OPCODE_PING = 0x9;
export const WS_OPCODE_PONG = 0xa;

const UPGRADE_SECURITY_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
};

function firstHeader(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0]?.trim() ?? "";
  return value?.trim() ?? "";
}

/** Validates required RFC 6455 client upgrade headers and returns `Sec-WebSocket-Key`, or null. */
export function validateWebSocketUpgradeHeaders(headers: IncomingHttpHeaders): string | null {
  if (firstHeader(headers.upgrade).toLowerCase() !== "websocket") return null;
  if (firstHeader(headers["sec-websocket-version"]) !== "13") return null;
  const key = firstHeader(headers["sec-websocket-key"]);
  if (!key) return null;
  try {
    const decoded = Buffer.from(key, "base64");
    if (decoded.length !== 16 || decoded.toString("base64") !== key) return null;
  } catch {
    return null;
  }
  return key;
}

export function computeWebSocketAccept(key: string): string {
  return createHash("sha1").update(`${key}${WS_GUID}`, "ascii").digest("base64");
}

/** Writes a clean pre-upgrade HTTP refusal and closes the socket. */
export function writeHttpUpgradeRejection(
  socket: Duplex,
  status: number,
  body: string,
  extraHeaders: Record<string, string> = {},
): void {
  if (socket.destroyed || !socket.writable) return;
  const payload = Buffer.from(body, "utf8");
  const reason = STATUS_CODES[status] ?? "Error";
  const mergedHeaders: Record<string, string> = {
    ...UPGRADE_SECURITY_HEADERS,
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": String(payload.length),
    Connection: "close",
    ...extraHeaders,
  };
  const lines = [`HTTP/1.1 ${status} ${reason}`];
  for (const [name, value] of Object.entries(mergedHeaders)) {
    lines.push(`${name}: ${value}`);
  }
  socket.end(`${lines.join("\r\n")}\r\n\r\n${body}`);
}

/** Writes the RFC 6455 `101 Switching Protocols` response headers to complete the upgrade. */
export function writeWebSocketUpgradeAccept(socket: Duplex, key: string): void {
  if (socket.destroyed || !socket.writable) return;
  const accept = computeWebSocketAccept(key);
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\n` +
      `Upgrade: websocket\r\n` +
      `Connection: Upgrade\r\n` +
      `Sec-WebSocket-Accept: ${accept}\r\n` +
      `\r\n`,
  );
}

/** Encodes a single unmasked server -> client RFC 6455 frame. */
export function encodeWebSocketFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = length;
  } else if (length <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return length === 0 ? header : Buffer.concat([header, payload]);
}

/** Encodes a server -> client WebSocket Close frame (code + optional UTF-8 reason). */
export function encodeWebSocketCloseFrame(code = 1000, reason = ""): Buffer {
  const reasonBytes = Buffer.from(reason, "utf8").subarray(0, MAX_CONTROL_PAYLOAD_BYTES - 2);
  const body = Buffer.allocUnsafe(2 + reasonBytes.length);
  body.writeUInt16BE(code, 0);
  reasonBytes.copy(body, 2);
  return encodeWebSocketFrame(WS_OPCODE_CLOSE, body);
}

export interface WebSocketFrameHandlers {
  onData(payload: Buffer): void;
  onPing(payload: Buffer): void;
  onClose(code: number, reason: string): void;
  onProtocolError(code: number, reason: string): void;
}

/**
 * Incremental RFC 6455 client -> server frame decoder.
 * Client frames must be masked (RFC 6455 §5.1); data frames stream immediately to `onData`.
 */
export class WebSocketFrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);
  private fragmented = false;
  private failed = false;

  constructor(private readonly handlers: WebSocketFrameHandlers) {}

  push(chunk: Buffer): void {
    if (this.failed || chunk.length === 0) return;
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    this.drain();
  }

  private fail(code: number, reason: string): void {
    if (this.failed) return;
    this.failed = true;
    this.buffer = Buffer.alloc(0);
    this.handlers.onProtocolError(code, reason);
  }

  private drain(): void {
    let offset = 0;
    while (!this.failed && this.buffer.length - offset >= 2) {
      const first = this.buffer[offset]!;
      const second = this.buffer[offset + 1]!;
      const fin = (first & 0x80) !== 0;
      const rsv = first & 0x70;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      if (rsv !== 0) {
        this.fail(1002, "Unexpected reserved bits.");
        return;
      }
      if (!masked) {
        this.fail(1002, "Client frames must be masked.");
        return;
      }
      let payloadLength = second & 0x7f;
      let cursor = offset + 2;
      if (payloadLength === 126) {
        if (this.buffer.length - cursor < 2) break;
        payloadLength = this.buffer.readUInt16BE(cursor);
        cursor += 2;
      } else if (payloadLength === 127) {
        if (this.buffer.length - cursor < 8) break;
        const bigLength = this.buffer.readBigUInt64BE(cursor);
        if (bigLength > BigInt(MAX_FRAME_PAYLOAD_BYTES)) {
          this.fail(1009, "Frame payload too large.");
          return;
        }
        payloadLength = Number(bigLength);
        cursor += 8;
      }
      if (payloadLength > MAX_FRAME_PAYLOAD_BYTES) {
        this.fail(1009, "Frame payload too large.");
        return;
      }
      const isControl = opcode >= 0x8;
      if (isControl && (!fin || payloadLength > MAX_CONTROL_PAYLOAD_BYTES)) {
        this.fail(1002, "Invalid control frame.");
        return;
      }
      const frameEnd = cursor + 4 + payloadLength;
      if (this.buffer.length < frameEnd) break;

      const m0 = this.buffer[cursor]!;
      const m1 = this.buffer[cursor + 1]!;
      const m2 = this.buffer[cursor + 2]!;
      const m3 = this.buffer[cursor + 3]!;
      const payload = Buffer.allocUnsafe(payloadLength);
      const dataStart = cursor + 4;
      for (let index = 0; index < payloadLength; index += 1) {
        const maskByte = index % 4 === 0 ? m0 : index % 4 === 1 ? m1 : index % 4 === 2 ? m2 : m3;
        payload[index] = this.buffer[dataStart + index]! ^ maskByte;
      }
      offset = frameEnd;

      if (opcode === WS_OPCODE_BINARY || opcode === WS_OPCODE_TEXT) {
        if (this.fragmented) {
          this.fail(1002, "Unexpected data frame during fragmented message.");
          return;
        }
        this.fragmented = !fin;
        if (payload.length > 0) this.handlers.onData(payload);
      } else if (opcode === WS_OPCODE_CONTINUATION) {
        if (!this.fragmented) {
          this.fail(1002, "Unexpected continuation frame.");
          return;
        }
        if (fin) this.fragmented = false;
        if (payload.length > 0) this.handlers.onData(payload);
      } else if (opcode === WS_OPCODE_PING) {
        this.handlers.onPing(payload);
      } else if (opcode === WS_OPCODE_PONG) {
        // Ignored.
      } else if (opcode === WS_OPCODE_CLOSE) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
        this.failed = true;
        this.buffer = Buffer.alloc(0);
        this.handlers.onClose(code, reason);
        return;
      } else {
        this.fail(1002, "Unsupported opcode.");
        return;
      }
    }
    if (offset > 0 && !this.failed) {
      this.buffer = offset >= this.buffer.length ? Buffer.alloc(0) : Buffer.from(this.buffer.subarray(offset));
    }
  }
}
