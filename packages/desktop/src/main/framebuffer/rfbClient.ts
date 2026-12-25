/**
 * RFB (VNC) client, versions 3.3/3.7/3.8 (RFC 6143; specs/vnc-framebuffer-preview.md). Plain
 * protocol code over a duplex stream: no Electron import, no sockets of its own, so it runs in Node
 * tests against a real server. Security None and VNC Authentication; encodings Raw, CopyRect,
 * Zlib and DesktopSize; the framebuffer is kept as RGBA.
 */
import type { Duplex } from "node:stream";
import {
  FRAMEBUFFER_MAX_AREA,
  FRAMEBUFFER_MAX_DIMENSION,
  FRAMEBUFFER_MAX_RESIZES,
  FRAMEBUFFER_RESIZE_WINDOW_MS,
} from "@orvlet/shared/framebuffer";
import { vncAuthResponse } from "./des.js";
import { RfbError } from "./rfbError.js";
import { ZlibStream } from "./rfbZlibStream.js";

const SECURITY_NONE = 1;
const SECURITY_VNC_AUTH = 2;
const ENCODING_RAW = 0;
const ENCODING_COPYRECT = 1;
const ENCODING_ZLIB = 6;
const ENCODING_DESKTOP_SIZE = -223;
const MAX_SERVER_STRING = 1024 * 1024;
const MAX_ZLIB_BYTES = 16 * 1024 * 1024;

export { RfbError } from "./rfbError.js";
export { ZlibStream } from "./rfbZlibStream.js";

export interface RfbRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RfbSessionOptions {
  socket: Duplex;
  password?: string;
  /** Called after each server update was decoded, with the regions it changed. */
  onUpdate(regions: RfbRegion[]): void;
  onResize(width: number, height: number): void;
  /** Called once when the session ends after the handshake (server close, error, close()). */
  onClose(reason: string): void;
}

export interface RfbSession {
  readonly name: string;
  readonly protocolVersion: string;
  width(): number;
  height(): number;
  /** RGBA, row-major, `width() * height() * 4` bytes. */
  framebuffer(): Uint8Array;
  sendPointer(x: number, y: number, buttons: number): void;
  sendKey(keysym: number, down: boolean): void;
  /** Asks the server for the whole screen (non-incremental). */
  requestFullUpdate(): void;
  close(): void;
}

/** Reads exact byte counts from a stream. */
class ByteReader {
  private buffered: Buffer[] = [];
  private length = 0;
  private waiter: { size: number; resolve: (value: Buffer) => void; reject: (error: Error) => void } | null = null;
  private failure: Error | null = null;

  constructor(socket: Duplex) {
    socket.on("data", (chunk: Buffer) => {
      this.buffered.push(chunk);
      this.length += chunk.length;
      this.pump();
    });
    const end = (error?: Error) => this.fail(error ?? new RfbError("connect_failed", "The server closed the connection."));
    socket.on("end", () => end());
    socket.on("close", () => end());
    socket.on("error", (error) => end(new RfbError("connect_failed", error.message)));
  }

  fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.reject(error);
  }

  read(size: number): Promise<Buffer> {
    if (this.waiter) return Promise.reject(new Error("Concurrent read."));
    if (size === 0) return Promise.resolve(Buffer.alloc(0));
    return new Promise((resolve, reject) => {
      this.waiter = { size, resolve, reject };
      this.pump();
    });
  }

  private pump(): void {
    const waiter = this.waiter;
    if (!waiter) return;
    if (this.length >= waiter.size) {
      const all = this.buffered.length === 1 ? this.buffered[0]! : Buffer.concat(this.buffered, this.length);
      const out = all.subarray(0, waiter.size);
      const rest = all.subarray(waiter.size);
      this.buffered = rest.length > 0 ? [rest] : [];
      this.length = rest.length;
      this.waiter = null;
      waiter.resolve(Buffer.from(out));
      return;
    }
    if (this.failure) {
      this.waiter = null;
      waiter.reject(this.failure);
    }
  }
}


function readString(buffer: Buffer): string {
  return buffer.toString("utf8");
}

async function readReason(reader: ByteReader): Promise<string> {
  const length = (await reader.read(4)).readUInt32BE(0);
  if (length > MAX_SERVER_STRING) throw new RfbError("protocol_error", "The server sent an oversized message.");
  return readString(await reader.read(length));
}

function parseVersion(text: string): { major: number; minor: number } | null {
  const match = /^RFB (\d{3})\.(\d{3})\n$/u.exec(text);
  return match ? { major: Number(match[1]), minor: Number(match[2]) } : null;
}

function securityName(type: number): string {
  const names: Record<number, string> = { 1: "None", 2: "VNC Authentication", 16: "Tight", 18: "TLS", 19: "VeNCrypt", 30: "Apple Remote Desktop" };
  return names[type] ? `${names[type]} (${type})` : String(type);
}

/**
 * Runs the handshake and starts the update loop. Rejects with RfbError when the handshake fails;
 * the caller owns the socket and destroys it then.
 */
export async function startRfbSession(options: RfbSessionOptions): Promise<RfbSession> {
  const { socket } = options;
  const reader = new ByteReader(socket);
  const write = (bytes: Buffer) => {
    if (!socket.destroyed) socket.write(bytes);
  };

  // ── Version ──
  const serverVersion = parseVersion((await reader.read(12)).toString("latin1"));
  if (!serverVersion || serverVersion.major !== 3 || serverVersion.minor < 3) {
    throw new RfbError("protocol_error", "The server does not speak RFB 3.3 or later.");
  }
  const minor = serverVersion.minor >= 8 ? 8 : serverVersion.minor >= 7 ? 7 : 3;
  const protocolVersion = `3.${minor}`;
  write(Buffer.from(`RFB 003.00${minor}\n`, "latin1"));

  // ── Security ──
  let securityType: number;
  if (minor === 3) {
    securityType = (await reader.read(4)).readUInt32BE(0);
    if (securityType === 0) throw new RfbError("connect_failed", `The server refused the connection: ${await readReason(reader)}`);
  } else {
    const count = (await reader.read(1)).readUInt8(0);
    if (count === 0) throw new RfbError("connect_failed", `The server refused the connection: ${await readReason(reader)}`);
    const offered = [...(await reader.read(count))];
    if (offered.includes(SECURITY_NONE)) securityType = SECURITY_NONE;
    else if (offered.includes(SECURITY_VNC_AUTH)) securityType = SECURITY_VNC_AUTH;
    else {
      throw new RfbError(
        "unsupported_security",
        `The server offers only ${offered.map(securityName).join(", ")}; Orvlet supports None and VNC Authentication.`,
      );
    }
    if (securityType === SECURITY_VNC_AUTH && !options.password) {
      throw new RfbError("password_required", "The server asks for a VNC password.");
    }
    write(Buffer.from([securityType]));
  }
  if (securityType === SECURITY_VNC_AUTH) {
    if (!options.password) throw new RfbError("password_required", "The server asks for a VNC password.");
    const challenge = await reader.read(16);
    write(Buffer.from(vncAuthResponse(options.password, challenge)));
  } else if (securityType !== SECURITY_NONE) {
    throw new RfbError("unsupported_security", `The server requires ${securityName(securityType)}; Orvlet supports None and VNC Authentication.`);
  }
  // SecurityResult: always for VNC Authentication; for None only from 3.8 on.
  if (securityType === SECURITY_VNC_AUTH || minor === 8) {
    const result = (await reader.read(4)).readUInt32BE(0);
    if (result !== 0) {
      const reason = minor === 8 ? await readReason(reader) : "Authentication failed.";
      throw new RfbError("auth_failed", reason || "Authentication failed.");
    }
  }

  // ── Init ──
  write(Buffer.from([1])); // ClientInit: shared session.
  const init = await reader.read(24);
  let width = init.readUInt16BE(0);
  let height = init.readUInt16BE(2);
  const nameLength = init.readUInt32BE(20);
  if (nameLength > MAX_SERVER_STRING) throw new RfbError("protocol_error", "The server sent an oversized desktop name.");
  const name = readString(await reader.read(nameLength)) || "VNC desktop";
  const checkSize = (w: number, h: number) => {
    if (w < 1 || h < 1 || w > FRAMEBUFFER_MAX_DIMENSION || h > FRAMEBUFFER_MAX_DIMENSION || w * h > FRAMEBUFFER_MAX_AREA) {
      throw new RfbError("protocol_error", `The desktop size ${w}x${h} is not supported.`);
    }
  };
  checkSize(width, height);
  let framebuffer = new Uint8Array(width * height * 4);

  // SetPixelFormat: 32 bpp, depth 24, little-endian true color, R/G/B shifts 0/8/16 (RGBX bytes).
  const pixelFormat = Buffer.alloc(20);
  pixelFormat.writeUInt8(0, 0);
  pixelFormat.writeUInt8(32, 4);
  pixelFormat.writeUInt8(24, 5);
  pixelFormat.writeUInt8(0, 6);
  pixelFormat.writeUInt8(1, 7);
  pixelFormat.writeUInt16BE(255, 8);
  pixelFormat.writeUInt16BE(255, 10);
  pixelFormat.writeUInt16BE(255, 12);
  pixelFormat.writeUInt8(0, 14);
  pixelFormat.writeUInt8(8, 15);
  pixelFormat.writeUInt8(16, 16);
  write(pixelFormat);
  const encodings = [ENCODING_ZLIB, ENCODING_COPYRECT, ENCODING_RAW, ENCODING_DESKTOP_SIZE];
  const setEncodings = Buffer.alloc(4 + encodings.length * 4);
  setEncodings.writeUInt8(2, 0);
  setEncodings.writeUInt16BE(encodings.length, 2);
  encodings.forEach((encoding, index) => setEncodings.writeInt32BE(encoding, 4 + index * 4));
  write(setEncodings);

  const requestUpdate = (incremental: boolean) => {
    const message = Buffer.alloc(10);
    message.writeUInt8(3, 0);
    message.writeUInt8(incremental ? 1 : 0, 1);
    message.writeUInt16BE(0, 2);
    message.writeUInt16BE(0, 4);
    message.writeUInt16BE(width, 6);
    message.writeUInt16BE(height, 8);
    write(message);
  };
  requestUpdate(false);

  const zlib = new ZlibStream();
  let resizeTimes: number[] = [];
  let closed = false;
  const finish = (reason: string) => {
    if (closed) return;
    closed = true;
    zlib.close();
    reader.fail(new RfbError("connect_failed", reason));
    if (!socket.destroyed) socket.destroy();
    options.onClose(reason);
  };

  const inBounds = (x: number, y: number, w: number, h: number) => x + w <= width && y + h <= height;
  const putPixels = (x: number, y: number, w: number, h: number, pixels: Buffer) => {
    for (let row = 0; row < h; row += 1) {
      const target = ((y + row) * width + x) * 4;
      const source = row * w * 4;
      for (let column = 0; column < w; column += 1) {
        const offset = target + column * 4;
        const from = source + column * 4;
        framebuffer[offset] = pixels[from]!;
        framebuffer[offset + 1] = pixels[from + 1]!;
        framebuffer[offset + 2] = pixels[from + 2]!;
        framebuffer[offset + 3] = 255;
      }
    }
  };
  const copyRect = (srcX: number, srcY: number, x: number, y: number, w: number, h: number) => {
    const copy = new Uint8Array(w * h * 4);
    for (let row = 0; row < h; row += 1) {
      const start = ((srcY + row) * width + srcX) * 4;
      copy.set(framebuffer.subarray(start, start + w * 4), row * w * 4);
    }
    for (let row = 0; row < h; row += 1) {
      const start = ((y + row) * width + x) * 4;
      framebuffer.set(copy.subarray(row * w * 4, (row + 1) * w * 4), start);
    }
  };

  async function readUpdate(): Promise<void> {
    const header = await reader.read(3);
    const count = header.readUInt16BE(1);
    const regions: RfbRegion[] = [];
    for (let index = 0; index < count; index += 1) {
      const rect = await reader.read(12);
      const x = rect.readUInt16BE(0);
      const y = rect.readUInt16BE(2);
      const w = rect.readUInt16BE(4);
      const h = rect.readUInt16BE(6);
      const encoding = rect.readInt32BE(8);
      if (encoding === ENCODING_DESKTOP_SIZE) {
        const at = Date.now();
        resizeTimes = resizeTimes.filter((time) => at - time < FRAMEBUFFER_RESIZE_WINDOW_MS);
        if (resizeTimes.length >= FRAMEBUFFER_MAX_RESIZES) {
          throw new RfbError("protocol_error", "The server changed the desktop size too often.");
        }
        resizeTimes.push(at);
        checkSize(w, h);
        width = w;
        height = h;
        framebuffer = new Uint8Array(width * height * 4);
        options.onResize(width, height);
        regions.push({ x: 0, y: 0, width, height });
        continue;
      }
      if (!inBounds(x, y, w, h)) {
        throw new RfbError("protocol_error", `A rectangle ${w}x${h} at ${x},${y} lies outside the ${width}x${height} desktop.`);
      }
      if (encoding === ENCODING_RAW) {
        putPixels(x, y, w, h, await reader.read(w * h * 4));
      } else if (encoding === ENCODING_COPYRECT) {
        const source = await reader.read(4);
        const srcX = source.readUInt16BE(0);
        const srcY = source.readUInt16BE(2);
        if (!inBounds(srcX, srcY, w, h)) throw new RfbError("protocol_error", "A CopyRect source lies outside the desktop.");
        copyRect(srcX, srcY, x, y, w, h);
      } else if (encoding === ENCODING_ZLIB) {
        const length = (await reader.read(4)).readUInt32BE(0);
        if (length > MAX_ZLIB_BYTES) throw new RfbError("protocol_error", "A Zlib rectangle is too large.");
        putPixels(x, y, w, h, await zlib.decompress(await reader.read(length), w * h * 4));
      } else {
        throw new RfbError("protocol_error", `The server used encoding ${encoding}, which was not requested.`);
      }
      if (w > 0 && h > 0) regions.push({ x, y, width: w, height: h });
    }
    if (regions.length > 0) options.onUpdate(regions);
    requestUpdate(true);
  }

  async function loop(): Promise<void> {
    while (!closed) {
      const type = (await reader.read(1)).readUInt8(0);
      if (type === 0) {
        await readUpdate();
      } else if (type === 1) {
        const header = await reader.read(5);
        await reader.read(header.readUInt16BE(3) * 6);
      } else if (type === 2) {
        // Bell: ignored.
      } else if (type === 3) {
        // ServerCutText: read and discarded; the remote clipboard never leaves Main.
        const header = await reader.read(7);
        const length = header.readUInt32BE(3);
        if (length > MAX_SERVER_STRING) throw new RfbError("protocol_error", "The server sent an oversized clipboard.");
        await reader.read(length);
      } else {
        throw new RfbError("protocol_error", `Unknown server message type ${type}.`);
      }
    }
  }

  void loop().then(
    () => finish("The connection was closed."),
    (error: unknown) => finish(error instanceof Error ? error.message : String(error)),
  );

  return {
    name,
    protocolVersion,
    width: () => width,
    height: () => height,
    framebuffer: () => framebuffer,
    sendPointer(x, y, buttons) {
      if (closed) return;
      const message = Buffer.alloc(6);
      message.writeUInt8(5, 0);
      message.writeUInt8(buttons & 0xff, 1);
      message.writeUInt16BE(Math.max(0, Math.min(width - 1, x)), 2);
      message.writeUInt16BE(Math.max(0, Math.min(height - 1, y)), 4);
      write(message);
    },
    sendKey(keysym, down) {
      if (closed) return;
      const message = Buffer.alloc(8);
      message.writeUInt8(4, 0);
      message.writeUInt8(down ? 1 : 0, 1);
      message.writeUInt32BE(keysym >>> 0, 4);
      write(message);
    },
    requestFullUpdate() {
      if (!closed) requestUpdate(false);
    },
    close() {
      finish("Disconnected.");
    },
  };
}

/** The RGBA bytes of one region of a framebuffer. */
export function extractRegion(framebuffer: Uint8Array, framebufferWidth: number, region: RfbRegion): Uint8Array {
  const out = new Uint8Array(region.width * region.height * 4);
  for (let row = 0; row < region.height; row += 1) {
    const start = ((region.y + row) * framebufferWidth + region.x) * 4;
    out.set(framebuffer.subarray(start, start + region.width * 4), row * region.width * 4);
  }
  return out;
}
