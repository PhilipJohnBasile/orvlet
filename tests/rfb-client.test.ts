// VNC framebuffer preview (specs/vnc-framebuffer-preview.md): the RFB client and session registry
// against a real RFB server written for this test on 127.0.0.1. Run:
//   pnpm exec tsx --test tests/rfb-client.test.ts
import assert from "node:assert/strict";
import { createServer, type Server, type Socket } from "node:net";
import { test } from "node:test";
import { deflateSync, constants as zlibConstants, createDeflate } from "node:zlib";
import { keysymForKey, normalizeFramebufferHost, type FramebufferEvent } from "../packages/shared/src/framebuffer.ts";
import { desEncryptBlock, vncAuthResponse } from "../packages/desktop/src/main/framebuffer/des.ts";
import { createFramebufferSessions } from "../packages/desktop/src/main/framebuffer/framebufferSessions.ts";
import { ZlibStream } from "../packages/desktop/src/main/framebuffer/rfbClient.ts";

// ── A small RFB server ──

interface ServerScript {
  version?: string;
  security?: number[];
  password?: string;
  width?: number;
  height?: number;
  name?: string;
  /** Called after the client's SetPixelFormat/SetEncodings and first update request. */
  onReady?: (peer: Peer) => void | Promise<void>;
}

class Peer {
  received: Buffer[] = [];
  private buffer = Buffer.alloc(0);
  private waiters: Array<{ size: number; resolve: (value: Buffer) => void }> = [];
  private deflater = createDeflate();
  private deflated: Buffer[] = [];

  constructor(readonly socket: Socket) {
    socket.on("data", (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.pump();
    });
    this.deflater.on("data", (chunk: Buffer) => this.deflated.push(chunk));
  }

  private pump() {
    while (this.waiters.length > 0 && this.buffer.length >= this.waiters[0]!.size) {
      const waiter = this.waiters.shift()!;
      const out = this.buffer.subarray(0, waiter.size);
      this.buffer = this.buffer.subarray(waiter.size);
      this.received.push(Buffer.from(out));
      waiter.resolve(Buffer.from(out));
    }
  }

  read(size: number): Promise<Buffer> {
    return new Promise((resolve) => {
      this.waiters.push({ size, resolve });
      this.pump();
    });
  }

  write(bytes: Buffer | number[]) {
    this.socket.write(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes));
  }

  /** Reads one client message and returns [type, body]. */
  async message(): Promise<{ type: number; body: Buffer }> {
    const type = (await this.read(1))[0]!;
    if (type === 0) return { type, body: await this.read(19) };
    if (type === 2) {
      const head = await this.read(3);
      return { type, body: Buffer.concat([head, await this.read(head.readUInt16BE(1) * 4)]) };
    }
    if (type === 3) return { type, body: await this.read(9) };
    if (type === 4) return { type, body: await this.read(7) };
    if (type === 5) return { type, body: await this.read(5) };
    throw new Error(`unexpected client message ${type}`);
  }

  /** Reads messages until one of `type` arrives. */
  async until(type: number): Promise<Buffer> {
    for (;;) {
      const next = await this.message();
      if (next.type === type) return next.body;
    }
  }

  async zlib(raw: Buffer): Promise<Buffer> {
    await new Promise<void>((resolve) => {
      this.deflater.write(raw);
      this.deflater.flush(zlibConstants.Z_SYNC_FLUSH, () => resolve());
    });
    const out = Buffer.concat(this.deflated);
    this.deflated = [];
    return out;
  }
}

function rect(x: number, y: number, w: number, h: number, encoding: number): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(x, 0);
  header.writeUInt16BE(y, 2);
  header.writeUInt16BE(w, 4);
  header.writeUInt16BE(h, 6);
  header.writeInt32BE(encoding, 8);
  return header;
}

function update(parts: Buffer[], count: number): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt8(0, 0);
  header.writeUInt16BE(count, 2);
  return Buffer.concat([header, ...parts]);
}

/** RGBX pixels of one color. */
function solid(w: number, h: number, [r, g, b]: [number, number, number]): Buffer {
  const out = Buffer.alloc(w * h * 4);
  for (let index = 0; index < w * h; index += 1) out.set([r, g, b, 0], index * 4);
  return out;
}

async function startServer(script: ServerScript): Promise<{ server: Server; port: number; peers: Peer[]; errors: string[] }> {
  const peers: Peer[] = [];
  const errors: string[] = [];
  const server = createServer((socket) => {
    const peer = new Peer(socket);
    peers.push(peer);
    socket.on("error", () => undefined);
    void (async () => {
      const version = script.version ?? "RFB 003.008\n";
      peer.write(Buffer.from(version, "latin1"));
      const answer = (await peer.read(12)).toString("latin1");
      const minor = Number(answer.slice(8, 11));
      const security = script.security ?? [1];
      let chosen: number;
      if (minor === 3) {
        chosen = security[0]!;
        const out = Buffer.alloc(4);
        out.writeUInt32BE(chosen, 0);
        peer.write(out);
      } else {
        peer.write([security.length, ...security]);
        chosen = (await peer.read(1))[0]!;
      }
      if (chosen === 2) {
        const challenge = Buffer.from("0123456789abcdef0123456789abcdef", "hex");
        peer.write(challenge);
        const response = await peer.read(16);
        const expected = Buffer.from(vncAuthResponse(script.password ?? "", challenge));
        if (!response.equals(expected)) {
          const reason = Buffer.from("Wrong password");
          const out = Buffer.alloc(8);
          out.writeUInt32BE(1, 0);
          out.writeUInt32BE(reason.length, 4);
          peer.write(minor === 8 ? Buffer.concat([out, reason]) : out.subarray(0, 4));
          socket.end();
          return;
        }
        peer.write([0, 0, 0, 0]);
      } else if (minor === 8) {
        peer.write([0, 0, 0, 0]);
      }
      await peer.read(1); // ClientInit
      const name = Buffer.from(script.name ?? "Test desktop");
      const init = Buffer.alloc(24);
      init.writeUInt16BE(script.width ?? 4, 0);
      init.writeUInt16BE(script.height ?? 3, 2);
      init.writeUInt32BE(name.length, 20);
      peer.write(Buffer.concat([init, name]));
      await script.onReady?.(peer);
    })().catch((error: unknown) => errors.push(String(error)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return { server, port: address.port, peers, errors };
}

function registry() {
  const events: Array<{ ownerId: number; event: FramebufferEvent }> = [];
  const sessions = createFramebufferSessions({ send: (ownerId, event) => events.push({ ownerId, event }), connectTimeoutMs: 3_000 });
  return { sessions, events };
}

async function waitFor<T>(check: () => T | undefined, label: string, timeoutMs = 3_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// ── Tests ──

test("DES matches the FIPS 81 vector; keysyms and hosts", () => {
  const cipher = desEncryptBlock(Buffer.from("133457799BBCDFF1", "hex"), Buffer.from("0123456789ABCDEF", "hex"));
  assert.equal(Buffer.from(cipher).toString("hex"), "85e813540f0ab405");
  assert.equal(keysymForKey("a"), 0x61);
  assert.equal(keysymForKey("é"), 0xe9);
  assert.equal(keysymForKey("€"), 0x0100_20ac);
  assert.equal(keysymForKey("Enter"), 0xff0d);
  assert.equal(keysymForKey("ArrowLeft"), 0xff51);
  assert.equal(keysymForKey("Shift", "ShiftRight"), 0xffe2);
  assert.equal(keysymForKey("F12"), 0xffc9);
  assert.equal(keysymForKey("Dead"), null);
  assert.equal(normalizeFramebufferHost("vm.local"), "vm.local");
  assert.equal(normalizeFramebufferHost("192.168.1.5"), "192.168.1.5");
  assert.equal(normalizeFramebufferHost("[::1]"), "::1");
  assert.equal(normalizeFramebufferHost("http://evil"), null);
  assert.equal(normalizeFramebufferHost("a b"), null);
  assert.equal(normalizeFramebufferHost("::1"), null, "IPv6 needs brackets");
});

test("3.8 with None: init, pixel format, encodings, Raw, CopyRect, Zlib on one stream, DesktopSize, cut text, input", async (t) => {
  const done: { resolve?: () => void } = {};
  const finished = new Promise<void>((resolve) => (done.resolve = resolve));
  const seen: { pixelFormat?: Buffer; encodings?: Buffer; firstRequest?: Buffer; incremental: number; pointer?: Buffer; key?: Buffer } = { incremental: 0 };
  // The server sends its next update only when the test lets it, so each frame can be inspected.
  const gates: Array<() => void> = [];
  const gate = () => new Promise<void>((resolve) => gates.push(resolve));
  const open = async () => {
    await waitFor(() => (gates.length > 0 ? true : undefined), "the server waiting");
    gates.shift()!();
  };
  const { server, port, errors } = await startServer({
    name: "Build VM",
    onReady: async (peer) => {
      seen.pixelFormat = await peer.until(0);
      seen.encodings = await peer.until(2);
      seen.firstRequest = await peer.until(3);
      // Update 1: the whole 4x3 screen red (Raw), then a green 2x1 Zlib patch at 1,1.
      peer.write(update([rect(0, 0, 4, 3, 0), solid(4, 3, [255, 0, 0])], 1));
      assert.equal((await peer.until(3))[0], 1, "incremental after the first update");
      seen.incremental += 1;
      await gate();
      const z1 = await peer.zlib(solid(2, 1, [0, 255, 0]));
      const length1 = Buffer.alloc(4);
      length1.writeUInt32BE(z1.length, 0);
      // A clipboard message in between is discarded.
      const cut = Buffer.alloc(8);
      cut.writeUInt8(3, 0);
      cut.writeUInt32BE(5, 4);
      peer.write(Buffer.concat([cut, Buffer.from("hello")]));
      peer.write(update([rect(1, 1, 2, 1, 6), length1, z1], 1));
      await peer.until(3);
      await gate();
      // Update 3: a second Zlib patch on the same stream (blue at 0,2) and a CopyRect of 1,1 (green) to 3,0.
      const z2 = await peer.zlib(solid(1, 1, [0, 0, 255]));
      const length2 = Buffer.alloc(4);
      length2.writeUInt32BE(z2.length, 0);
      const copySource = Buffer.alloc(4);
      copySource.writeUInt16BE(1, 0);
      copySource.writeUInt16BE(1, 2);
      peer.write(update([rect(0, 2, 1, 1, 6), length2, z2, rect(3, 0, 1, 1, 1), copySource], 2));
      await peer.until(3);
      await gate();
      // Update 4: the desktop grows to 5x3 (DesktopSize) and is painted white.
      peer.write(update([rect(0, 0, 5, 3, -223), rect(0, 0, 5, 3, 0), solid(5, 3, [255, 255, 255])], 2));
      await peer.until(3);
      seen.pointer = await peer.until(5);
      seen.key = await peer.until(4);
      done.resolve?.();
    },
  });
  t.after(() => server.close());
  const { sessions, events } = registry();
  t.after(() => sessions.dispose());

  const connected = await sessions.connect(7, { host: "127.0.0.1", port });
  assert.ok(connected.ok, JSON.stringify(connected));
  assert.deepEqual({ width: connected.width, height: connected.height, name: connected.name }, { width: 4, height: 3, name: "Build VM" });

  const rectEvents = () => events.filter((entry) => entry.event.kind === "rects").map((entry) => entry.event as Extract<FramebufferEvent, { kind: "rects" }>);
  const frame = async (count: number) => {
    await waitFor(() => (rectEvents().length >= count ? true : undefined), `frame ${count}`);
    const next = rectEvents()[count - 1]!;
    sessions.ack(7, connected.ok ? connected.sessionId : "", next.seq);
    return next;
  };
  const pixel = (event: Extract<FramebufferEvent, { kind: "rects" }>, x: number, y: number) => {
    const rect = event.rects[0]!;
    const offset = ((y - rect.y) * rect.width + (x - rect.x)) * 4;
    return [...rect.data.subarray(offset, offset + 4)];
  };
  const first = await frame(1);
  assert.deepEqual(pixel(first, 0, 0), [255, 0, 0, 255], "RGBX becomes RGBA with alpha 255");
  await open();
  const second = await frame(2);
  assert.deepEqual(second.rects.map((r) => [r.x, r.y, r.width, r.height]), [[1, 1, 2, 1]]);
  assert.deepEqual([...second.rects[0]!.data], [0, 255, 0, 255, 0, 255, 0, 255]);
  await open();
  const third = await frame(3);
  assert.deepEqual(third.rects.map((r) => [r.x, r.y, r.width, r.height]), [[0, 0, 4, 3]], "one bounding box for the update's two rectangles");
  assert.deepEqual(pixel(third, 0, 2), [0, 0, 255, 255], "the second Zlib rectangle used the same stream");
  assert.deepEqual(pixel(third, 3, 0), [0, 255, 0, 255], "CopyRect copied the green pixel");
  await open();
  await frame(4);
  assert.ok(events.some((entry) => entry.event.kind === "resize" && entry.event.width === 5 && entry.event.height === 3));
  assert.ok(events.every((entry) => entry.ownerId === 7));

  // SetPixelFormat: 32 bpp, depth 24, little-endian, true color, max 255, shifts 0/8/16.
  const format = seen.pixelFormat!;
  assert.deepEqual([format[3], format[4], format[5], format[6]], [32, 24, 0, 1]);
  assert.deepEqual([format.readUInt16BE(7), format.readUInt16BE(9), format.readUInt16BE(11)], [255, 255, 255]);
  assert.deepEqual([format[13], format[14], format[15]], [0, 8, 16]);
  const encodingList = [];
  for (let index = 0; index < seen.encodings!.readUInt16BE(1); index += 1) encodingList.push(seen.encodings!.readInt32BE(3 + index * 4));
  assert.deepEqual(encodingList.sort((a, b) => a - b), [-223, 0, 1, 6]);
  assert.equal(seen.firstRequest![0], 0, "the first request is not incremental");

  const sessionId = connected.sessionId;
  sessions.pointer(99, { sessionId, x: 1, y: 1, buttons: 4 }); // another owner: ignored
  sessions.pointer(7, { sessionId, x: 3, y: 2, buttons: 1 });
  sessions.key(7, { sessionId, keysym: 0xff0d, down: true });
  await finished;
  assert.deepEqual([...seen.pointer!], [1, 0, 3, 0, 2], "left button at 3,2 (the other owner's pointer was dropped)");
  assert.equal(seen.key![0], 1);
  assert.equal(seen.key!.readUInt32BE(3), 0xff0d);

  // A refresh sends the whole framebuffer (now white 5x3) to the owner only.
  const before = events.length;
  sessions.refresh(99, sessionId);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(events.length, before);
  sessions.refresh(7, sessionId);
  await waitFor(() => (events.length > before ? true : undefined), "the refresh frame");
  const full = events.at(-1)!.event as Extract<FramebufferEvent, { kind: "rects" }>;
  assert.deepEqual([full.rects[0]!.width, full.rects[0]!.height, full.rects[0]!.data.length], [5, 3, 60]);
  assert.ok(full.rects[0]!.data.every((value) => value === 255));

  sessions.disconnect(99, sessionId);
  assert.equal(sessions.count(), 1, "another owner cannot disconnect");
  sessions.disconnect(7, sessionId);
  assert.equal(sessions.count(), 0);
  assert.equal(events.at(-1)!.event.kind, "closed");
  assert.deepEqual(errors, []);
});

test("VNC Authentication: right password, wrong password, missing password; 3.7 and 3.3 servers", async (t) => {
  for (const version of ["RFB 003.008\n", "RFB 003.007\n", "RFB 003.003\n"]) {
    const { server, port } = await startServer({ version, security: [2], password: "s3cret!!extra" });
    t.after(() => server.close());
    const { sessions } = registry();
    t.after(() => sessions.dispose());
    const good = await sessions.connect(1, { host: "127.0.0.1", port, password: "s3cret!!extra" });
    assert.ok(good.ok, `${version.trim()} ${JSON.stringify(good)}`);
    const bad = await sessions.connect(1, { host: "127.0.0.1", port, password: "nope" });
    assert.equal(!bad.ok && bad.code, "auth_failed", version.trim());
    if (version === "RFB 003.008\n") assert.match(!bad.ok ? bad.message : "", /Wrong password/u);
    if (version !== "RFB 003.003\n") {
      const missing = await sessions.connect(1, { host: "127.0.0.1", port });
      assert.equal(!missing.ok && missing.code, "password_required", version.trim());
    }
    sessions.dispose();
  }
});

test("unsupported security, old versions, bad requests, the session cap and a malformed rectangle", async (t) => {
  const ard = await startServer({ security: [30, 19] });
  t.after(() => ard.server.close());
  const { sessions, events } = registry();
  t.after(() => sessions.dispose());
  const refused = await sessions.connect(1, { host: "127.0.0.1", port: ard.port });
  assert.equal(!refused.ok && refused.code, "unsupported_security");
  assert.match(!refused.ok ? refused.message : "", /Apple Remote Desktop \(30\), VeNCrypt \(19\)/u);

  const old = await startServer({ version: "RFB 002.002\n" });
  t.after(() => old.server.close());
  const tooOld = await sessions.connect(1, { host: "127.0.0.1", port: old.port });
  assert.equal(!tooOld.ok && tooOld.code, "protocol_error");

  assert.equal((await sessions.connect(1, { host: "http://x", port: 5900 })).ok, false);
  const badPort = await sessions.connect(1, { host: "127.0.0.1", port: 70_000 });
  assert.equal(!badPort.ok && badPort.code, "invalid_request");

  // A rectangle outside the desktop ends the session with a reason.
  const malformed = await startServer({
    onReady: async (peer) => {
      await peer.until(3);
      peer.write(update([rect(3, 2, 5, 5, 0)], 1));
    },
  });
  t.after(() => malformed.server.close());
  const session = await sessions.connect(2, { host: "127.0.0.1", port: malformed.port });
  assert.ok(session.ok);
  const closed = await waitFor(() => events.find((entry) => entry.event.kind === "closed"), "the close event");
  assert.equal(closed.ownerId, 2);
  assert.match((closed.event as { reason: string }).reason, /outside the 4x3 desktop/u);
  assert.equal(sessions.count(), 0);

  // The cap: 8 sessions at a time; closing an owner's sessions frees them.
  const idle = await startServer({});
  t.after(() => idle.server.close());
  for (let index = 0; index < 8; index += 1) assert.ok((await sessions.connect(3, { host: "127.0.0.1", port: idle.port })).ok);
  const ninth = await sessions.connect(3, { host: "127.0.0.1", port: idle.port });
  assert.equal(!ninth.ok && ninth.code, "too_many_sessions");
  sessions.disconnectOwner(3);
  assert.equal(sessions.count(), 0);
});

test("a server that never answers times out; a closed port fails to connect", async (t) => {
  const silent = createServer(() => undefined);
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  t.after(() => silent.close());
  const port = (silent.address() as { port: number }).port;
  const sessions = createFramebufferSessions({ send: () => undefined, connectTimeoutMs: 300 });
  t.after(() => sessions.dispose());
  const slow = await sessions.connect(1, { host: "127.0.0.1", port });
  assert.equal(!slow.ok && slow.code, "timeout");
  silent.close();
  const unused = createServer();
  await new Promise<void>((resolve) => unused.listen(0, "127.0.0.1", resolve));
  const freePort = (unused.address() as { port: number }).port;
  await new Promise<void>((resolve) => unused.close(() => resolve()));
  const refused = await sessions.connect(1, { host: "127.0.0.1", port: freePort });
  assert.equal(!refused.ok && refused.code, "connect_failed");
  assert.ok(deflateSync); // zlib is available in this runtime
});

// ── A hostile server ──

test("a zlib bomb ends the session without inflating it (repro: 1x1 desktop, ~200 KB → ~200 MB)", async (t) => {
  const bomb = deflateSync(Buffer.alloc(200 * 1024 * 1024));
  assert.ok(bomb.length < 300 * 1024, `the payload is small (${bomb.length} bytes)`);

  // The stream itself stops at the first chunk past the rectangle's size.
  const stream = new ZlibStream();
  await assert.rejects(stream.decompress(bomb, 4), /inflated past its expected 4 bytes/u);
  assert.ok(stream.inflatedBytes < 1024 * 1024, `inflated ${stream.inflatedBytes} bytes before stopping`);
  assert.ok(stream.peakBytes <= 4);
  stream.close();

  // And through a real session.
  const { server, port } = await startServer({
    width: 1,
    height: 1,
    onReady: async (peer) => {
      await peer.until(3);
      const length = Buffer.alloc(4);
      length.writeUInt32BE(bomb.length, 0);
      peer.write(update([rect(0, 0, 1, 1, 6), length, bomb], 1));
    },
  });
  t.after(() => server.close());
  const { sessions, events } = registry();
  t.after(() => sessions.dispose());
  const before = process.memoryUsage().arrayBuffers;
  assert.ok((await sessions.connect(1, { host: "127.0.0.1", port })).ok);
  const closed = await waitFor(() => events.find((entry) => entry.event.kind === "closed"), "the close", 10_000);
  assert.match((closed.event as { reason: string }).reason, /inflated past/u);
  assert.ok(process.memoryUsage().arrayBuffers - before < 64 * 1024 * 1024, "no large inflated buffer");
  assert.equal(sessions.count(), 0);
});

test("an oversized desktop and too many size changes are refused", async (t) => {
  const huge = await startServer({ width: 4096, height: 4096 });
  t.after(() => huge.server.close());
  const { sessions, events } = registry();
  t.after(() => sessions.dispose());
  const refused = await sessions.connect(1, { host: "127.0.0.1", port: huge.port });
  assert.equal(!refused.ok && refused.code, "protocol_error");

  const storm = await startServer({
    onReady: async (peer) => {
      await peer.until(3);
      const resizes = Array.from({ length: 6 }, (_, index) => rect(0, 0, 4 + index, 3, -223));
      peer.write(update(resizes, resizes.length));
    },
  });
  t.after(() => storm.server.close());
  assert.ok((await sessions.connect(2, { host: "127.0.0.1", port: storm.port })).ok);
  const closed = await waitFor(() => events.find((entry) => entry.ownerId === 2 && entry.event.kind === "closed"), "the close");
  assert.match((closed.event as { reason: string }).reason, /desktop size too often/u);
});

test("backpressure: one frame in flight and one pending bounding box, whatever the server sends", async (t) => {
  let release: () => void = () => undefined;
  const firstSeen = new Promise<void>((resolve) => (release = resolve));
  const { server, port } = await startServer({
    width: 64,
    height: 64,
    onReady: async (peer) => {
      await peer.until(3);
      peer.write(update([rect(0, 0, 1, 1, 0), solid(1, 1, [1, 0, 0])], 1));
      await firstSeen;
      // Then 49 quick updates, one pixel each along the diagonal, while the first frame is unacknowledged.
      for (let index = 1; index < 50; index += 1) {
        peer.write(update([rect(index, index, 1, 1, 0), solid(1, 1, [index, 0, 0])], 1));
      }
    },
  });
  t.after(() => server.close());
  const events: FramebufferEvent[] = [];
  const sessions = createFramebufferSessions({ send: (_owner, event) => events.push(event) });
  t.after(() => sessions.dispose());
  const connected = await sessions.connect(1, { host: "127.0.0.1", port });
  assert.ok(connected.ok);
  await waitFor(() => (events.some((event) => event.kind === "rects") ? true : undefined), "the first frame");
  release();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(events.filter((event) => event.kind === "rects").length, 1, "nothing more is sent before the viewer draws");
  const first = events.find((event) => event.kind === "rects") as Extract<FramebufferEvent, { kind: "rects" }>;
  sessions.ack(1, connected.sessionId, first.seq + 1);
  sessions.ack(1, "someone-else", first.seq);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(events.filter((event) => event.kind === "rects").length, 1, "an ack for another frame or session releases nothing");
  sessions.ack(1, connected.sessionId, first.seq);
  await waitFor(() => (events.filter((event) => event.kind === "rects").length === 2 ? true : undefined), "the pending frame");
  const second = events.filter((event) => event.kind === "rects")[1] as Extract<FramebufferEvent, { kind: "rects" }>;
  assert.equal(second.rects.length, 1, "one bounding box");
  const box = second.rects[0]!;
  assert.ok(box.x + box.width >= 50 && box.y + box.height >= 50, "it covers everything changed meanwhile");
  // A late or repeated ack of the first frame never releases a third one.
  sessions.ack(1, connected.sessionId, first.seq);
  sessions.ack(1, connected.sessionId, first.seq);
  // With no ack at all nothing more is sent, however long the viewer stays silent (no timeout).
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  assert.equal(events.filter((event) => event.kind === "rects").length, 2, "still nothing without an ack");
  assert.equal(second.seq, first.seq + 1);
});
