// Run with: pnpm exec tsx --test --experimental-test-module-mocks tests/ios-simulator-screen-stream.test.ts
// specs/ios-simulator-stream.md: per-renderer stream ownership, bounded frames and input teardown.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mock, test } from "node:test";
import { PlatformChannels } from "../packages/shared/src/channels.ts";
import {
  isMobileDeviceScreenStreamEvent,
  validateMobileDeviceScreenInput,
  type MobileDeviceScreenStreamEvent,
} from "../packages/shared/src/mobile-devices.ts";
import {
  createMobileDeviceScreens,
  type MobileDeviceScreens,
} from "../packages/desktop/src/main/mobileDevices/mobileDeviceScreens.ts";

const DEVICE = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
const STREAM_A = "11111111-1111-4111-8111-111111111111";
const STREAM_B = "22222222-2222-4222-8222-222222222222";
const STREAM_C = "33333333-3333-4333-8333-333333333333";
const PNG_HEADER = Buffer.alloc(24);
Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(PNG_HEADER);
PNG_HEADER.writeUInt32BE(1170, 16);
PNG_HEADER.writeUInt32BE(2532, 20);

class FakeViewer extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly requests: Array<{ id: number; method: string; params: Record<string, unknown> }> = [];
  private pendingInput = "";

  constructor() {
    super();
    this.stdin.on("data", (chunk: Buffer) => {
      this.pendingInput += chunk.toString("utf8");
      while (true) {
        const newline = this.pendingInput.indexOf("\n");
        if (newline < 0) break;
        const line = this.pendingInput.slice(0, newline);
        this.pendingInput = this.pendingInput.slice(newline + 1);
        const request = JSON.parse(line) as { id: number; method: string; params: Record<string, unknown> };
        this.requests.push(request);
        if (request.method === "start") {
          this.reply(request.id, {
            streamId: request.params.streamId,
            width: 390,
            height: 844,
            inputAvailable: true,
          });
        } else if (request.method === "stop") {
          this.reply(request.id, {});
        } else {
          this.reply(request.id, { performed: request.params.kind });
        }
      }
    });
    setImmediate(() => this.stdout.write(`${JSON.stringify({ type: "ready", protocolVersion: 1 })}\n`));
  }

  reply(id: number, result: unknown): void {
    this.stdout.write(`${JSON.stringify({ type: "response", id, ok: true, result })}\n`);
  }

  emitFrame(streamId: string, sequence: number): void {
    this.stdout.write(`${JSON.stringify({
      type: "frame",
      streamId,
      sequence,
      mimeType: "image/jpeg",
      data: Buffer.from("jpeg").toString("base64"),
      width: 390,
      height: 844,
      capturedAt: Date.now(),
      targetFps: 15,
      cadenceReason: "battery-power",
    })}\n`);
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (this.exitCode !== null) return false;
    this.signalCode = signal;
    this.exitCode = 0;
    this.emit("exit", this.exitCode, signal);
    return true;
  }
}

type IpcHandler = (...args: unknown[]) => unknown;
const ipcHandlers = new Map<string, IpcHandler>();

class FakeApp extends EventEmitter {
  quitCalls = 0;

  quit(): void {
    this.quitCalls += 1;
  }
}

class FakeWebContents {
  readonly sent: Array<{ channel: string; payload: unknown }> = [];
  private destroyed = false;
  private readonly onceListeners = new Map<string, () => void>();

  constructor(readonly id: number) {}

  isDestroyed(): boolean {
    return this.destroyed;
  }

  send(channel: string, payload: unknown): void {
    this.sent.push({ channel, payload });
  }

  once(event: string, listener: () => void): void {
    this.onceListeners.set(event, listener);
  }

  destroy(): void {
    this.destroyed = true;
    this.onceListeners.get("destroyed")?.();
    this.onceListeners.delete("destroyed");
  }
}

const fakeApp = new FakeApp();
const fakeIpcMain = {
  handle(channel: string, handler: IpcHandler): void {
    ipcHandlers.set(channel, handler);
  },
};
mock.module("electron", { namedExports: { app: fakeApp, ipcMain: fakeIpcMain } });
const { registerMobileDeviceScreenIpcHandlers } = await import(
  "../packages/desktop/src/main/mobileDevices/mobileDeviceScreensIpc.ts"
);

async function fakeSimctl(directory: string): Promise<string> {
  const path = join(directory, "simctl");
  const pngHex = PNG_HEADER.toString("hex");
  await writeFile(path, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "list") {
  process.stdout.write(JSON.stringify({ devices: { "com.apple.CoreSimulator.SimRuntime.iOS-18-0": [{ udid: "${DEVICE}", name: "iPhone 16", state: "Booted", isAvailable: true }] } }));
} else if (args[0] === "io" && args[2] === "screenshot") {
  fs.writeFileSync(args[args.length - 1], Buffer.from("${pngHex}", "hex"));
} else {
  process.exitCode = 2;
}
`);
  await chmod(path, 0o755);
  return path;
}

test("stream protocol rejects malformed events and input without an owning stream", () => {
  assert.equal(isMobileDeviceScreenStreamEvent({
    type: "frame",
    frame: {
      streamId: STREAM_A,
      sequence: 1,
      mimeType: "image/jpeg",
      data: "aGVsbG8=",
      width: 390,
      height: 844,
      capturedAt: Date.now(),
    },
  }), true);
  assert.equal(isMobileDeviceScreenStreamEvent({ type: "error", streamId: STREAM_A, code: "invalid_frame", message: "bad" }), true);
  assert.equal(isMobileDeviceScreenStreamEvent({ type: "error", streamId: STREAM_A, code: "invalid frame", message: "bad" }), false);
  assert.equal(validateMobileDeviceScreenInput({
    platform: "ios",
    deviceId: DEVICE,
    streamId: STREAM_A,
    frameSequence: 1,
    input: { kind: "tap", x: 10, y: 20 },
  }).ok, true);
  assert.equal(validateMobileDeviceScreenInput({
    platform: "ios",
    deviceId: DEVICE,
    streamId: STREAM_A,
    frameSequence: 1,
    input: { kind: "key", key: "home" },
  }).ok, false);
});

// specs/ios-simulator-stream.md, "Helper location": a missing helper is reported before anything runs.
test("a stream start without an installed helper reports viewer_unavailable and spawns nothing", { skip: process.platform !== "darwin" }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-ios-stream-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const simctl = await fakeSimctl(directory);
  const screens = createMobileDeviceScreens({
    detect: async () => ({ simctl, adbPort: 5037 }),
    viewerPath: join(directory, "not-built", "orvlet-ios-simulator-viewer"),
  });
  t.after(() => screens.dispose());
  const events: MobileDeviceScreenStreamEvent[] = [];
  const result = await screens.startStream({ streamId: STREAM_A, deviceId: DEVICE }, 10, (event) => events.push(event));
  assert.deepEqual(result, { ok: false, code: "viewer_unavailable", message: "The iOS Simulator viewer helper is not installed." });
  assert.deepEqual(events, []);
  // The view-only path still works without the helper.
  const capture = await screens.capture({ platform: "ios", deviceId: DEVICE });
  assert.equal(capture.ok, true);
});

test("two iOS streams stay owner-scoped and stop independently", { skip: process.platform !== "darwin" }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-ios-stream-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const simctl = await fakeSimctl(directory);
  const viewers: FakeViewer[] = [];
  const screens = createMobileDeviceScreens({
    detect: async () => ({ simctl, adbPort: 5037 }),
    viewerPath: join(directory, "viewer"),
    spawnViewer: () => {
      const viewer = new FakeViewer();
      viewers.push(viewer);
      return viewer as unknown as ChildProcessWithoutNullStreams;
    },
  });
  t.after(() => screens.dispose());
  const eventsA: MobileDeviceScreenStreamEvent[] = [];
  const eventsB: MobileDeviceScreenStreamEvent[] = [];
  const [startedA, startedB] = await Promise.all([
    screens.startStream({ streamId: STREAM_A, deviceId: DEVICE }, 10, (event) => eventsA.push(event)),
    screens.startStream({ streamId: STREAM_B, deviceId: DEVICE }, 20, (event) => eventsB.push(event)),
  ]);
  assert.equal(startedA.ok, true);
  assert.equal(startedB.ok, true);
  assert.equal(viewers.length, 2);
  const viewerA = viewers.find((viewer) => viewer.requests.some((request) => request.method === "start" && request.params.streamId === STREAM_A));
  const viewerB = viewers.find((viewer) => viewer.requests.some((request) => request.method === "start" && request.params.streamId === STREAM_B));
  assert.ok(viewerA && viewerB);
  viewerA.emitFrame(STREAM_A, 1);
  viewerB.emitFrame(STREAM_B, 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(eventsA.map((event) => event.type), ["frame"]);
  assert.deepEqual(eventsB.map((event) => event.type), ["frame"]);
  const cadence = eventsA[0];
  assert.equal(cadence?.type, "frame");
  assert.equal(cadence.frame.targetFps, 15);
  assert.equal(cadence.frame.cadenceReason, "battery-power");
  assert.equal(isMobileDeviceScreenStreamEvent({ type: "frame", frame: { ...cadence.frame, targetFps: -1 } }), false);

  const requestA = {
    platform: "ios" as const,
    deviceId: DEVICE,
    streamId: STREAM_A,
    frameSequence: 1,
    input: { kind: "tap" as const, x: 10, y: 20 },
  };
  assert.equal((await screens.sendInput(requestA, 20)).ok, false, "a different renderer cannot use this stream");
  assert.equal((await screens.sendInput(requestA, 10)).ok, true);
  assert.equal(viewerA.requests.at(-1)?.method, "input");

  await screens.stopStream(STREAM_A, 10);
  assert.equal((await screens.sendInput(requestA, 10)).ok, false, "stopped streams reject new input");
  const requestB = { ...requestA, streamId: STREAM_B };
  assert.equal((await screens.sendInput(requestB, 20)).ok, true, "stopping one window leaves the other stream live");
  assert.deepEqual(eventsA.map((event) => event.type), ["frame"]);
  assert.deepEqual(eventsB.map((event) => event.type), ["frame"]);
  assert.ok(viewerA.requests.some((request) => request.method === "stop"));
  assert.equal(viewerB.exitCode, null);
  await screens.stopStream(STREAM_B, 20);
});

test("oversized helper output fails the stream and stops its process", { skip: process.platform !== "darwin" }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-ios-stream-limit-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const simctl = await fakeSimctl(directory);
  let viewer: FakeViewer | undefined;
  const screens = createMobileDeviceScreens({
    detect: async () => ({ simctl, adbPort: 5037 }),
    viewerPath: join(directory, "viewer"),
    spawnViewer: () => (viewer = new FakeViewer()) as unknown as ChildProcessWithoutNullStreams,
  });
  t.after(() => screens.dispose());
  const events: MobileDeviceScreenStreamEvent[] = [];
  const started = await screens.startStream({ streamId: STREAM_A, deviceId: DEVICE }, 10, (event) => events.push(event));
  assert.equal(started.ok, true);
  viewer!.stdout.write(`${" ".repeat(11 * 1024 * 1024)}\n`);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events.map((event) => event.type), ["error"]);
  assert.equal(viewer!.signalCode, "SIGTERM");
});

test("stream IPC targets the requesting renderer and stops only that renderer's streams", async () => {
  ipcHandlers.clear();
  fakeApp.removeAllListeners("before-quit");
  fakeApp.quitCalls = 0;
  const owners = new Map<string, number>();
  const eventHandlers = new Map<string, (event: MobileDeviceScreenStreamEvent) => void>();
  const stops: Array<{ streamId: string; ownerId: number; stopped: boolean }> = [];
  let disposed = false;
  const screens: MobileDeviceScreens = {
    list: async () => ({ supported: true, devices: [], notes: [] }),
    capture: async () => ({ ok: false, code: "unavailable", message: "Not used by this test." }),
    startStream: async (raw, ownerId, onEvent) => {
      const streamId = (raw as { streamId: string }).streamId.toLowerCase();
      owners.set(streamId, ownerId);
      eventHandlers.set(streamId, onEvent);
      return { ok: true, width: 390, height: 844, inputAvailable: true };
    },
    stopStream: async (raw, ownerId) => {
      const streamId = String(raw).toLowerCase();
      const stopped = owners.get(streamId) === ownerId;
      stops.push({ streamId, ownerId, stopped });
      if (stopped) owners.delete(streamId);
    },
    sendInput: async () => ({ ok: true }),
    dispose: async () => {
      disposed = true;
      owners.clear();
    },
  };
  registerMobileDeviceScreenIpcHandlers(screens);

  const senderA = new FakeWebContents(101);
  const senderB = new FakeWebContents(202);
  const invoke = (channel: string) => {
    const handler = ipcHandlers.get(channel);
    assert.ok(handler, `missing IPC handler ${channel}`);
    return handler;
  };
  const start = invoke(PlatformChannels.StartMobileDeviceScreenStream);
  const stop = invoke(PlatformChannels.StopMobileDeviceScreenStream);

  await start({ sender: senderA }, { streamId: STREAM_A, deviceId: DEVICE });
  await start({ sender: senderB }, { streamId: STREAM_B, deviceId: DEVICE });
  eventHandlers.get(STREAM_A)?.({
    type: "frame",
    frame: {
      streamId: STREAM_A,
      sequence: 1,
      mimeType: "image/jpeg",
      data: "aGVsbG8=",
      width: 390,
      height: 844,
      capturedAt: Date.now(),
    },
  });
  assert.equal(senderA.sent.length, 1);
  assert.equal(senderA.sent[0]?.channel, PlatformChannels.MobileDeviceScreenStreamEvent);
  assert.equal(senderB.sent.length, 0, "frames are never broadcast to another renderer");

  await stop({ sender: senderB }, { streamId: STREAM_A });
  assert.deepEqual(stops.at(-1), { streamId: STREAM_A, ownerId: senderB.id, stopped: false });
  assert.equal(owners.get(STREAM_A), senderA.id, "another renderer cannot stop this stream");
  await stop({ sender: senderA }, { streamId: STREAM_A });
  assert.deepEqual(stops.at(-1), { streamId: STREAM_A, ownerId: senderA.id, stopped: true });

  await start({ sender: senderB }, { streamId: STREAM_B, deviceId: DEVICE });
  senderB.destroy();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(stops.at(-1), { streamId: STREAM_B, ownerId: senderB.id, stopped: true });

  const senderC = new FakeWebContents(303);
  await start({ sender: senderC }, { streamId: STREAM_C, deviceId: DEVICE });
  let prevented = false;
  fakeApp.emit("before-quit", { preventDefault: () => { prevented = true; } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(prevented, true);
  assert.equal(disposed, true);
  assert.equal(fakeApp.quitCalls, 1);
});
