import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { MessageChannel } from "node:worker_threads";
import test from "node:test";
import { VSBuffer } from "../src/buffer.js";
import { ChannelClient } from "../src/channelClient.js";
import { ChannelServer } from "../src/channelServer.js";
import { CancellationTokenSource, Emitter, Event } from "../src/foundation.js";
import {
  type MessagePortPayload,
  MessagePortProtocol,
  SocketProtocol,
  ProtocolMessage,
  ProtocolMessageType,
  writeProtocolMessage,
} from "../src/protocol.js";
import { BufferReader, BufferWriter, deserialize, serialize } from "../src/serialization.js";

const size = 64 * 1024;
function encode(value: unknown): VSBuffer {
  const writer = new BufferWriter();
  serialize(writer, value);
  return writer.buffer;
}
function decode(frame: VSBuffer, borrowBinaryPayloads = false): any {
  return deserialize(new BufferReader(frame, { borrowBinaryPayloads }));
}
function bytes(length = size, seed = 17): Uint8Array {
  return Uint8Array.from({ length }, (_, index) => (index * 31 + seed) % 256);
}

test("default readers and VSBuffer.slice isolate; only binary opt-in shares", () => {
  for (const value of [bytes(), VSBuffer.wrap(bytes())]) {
    const frame = encode(value);
    const copied = decode(frame);
    const borrowed = decode(frame, true);
    const copy = copied instanceof VSBuffer ? copied.buffer : copied;
    const view = borrowed instanceof VSBuffer ? borrowed.buffer : borrowed;
    assert.notEqual(copy.buffer, frame.buffer.buffer);
    assert.equal(view.buffer, frame.buffer.buffer);
    assert.deepEqual(view, bytes());
    const ordinary = new BufferReader(frame, { borrowBinaryPayloads: true }).read(frame.byteLength);
    assert.notEqual(ordinary.buffer.buffer, frame.buffer.buffer);
    assert.notEqual(frame.slice(0).buffer.buffer, frame.buffer.buffer);
    frame.buffer.fill(0);
    assert.deepEqual(copy, bytes());
  }
  const frame = encode(bytes());
  const reader = new BufferReader(frame);
  const legacy = deserialize({ read: (length) => reader.read(length) });
  assert.notEqual(legacy.buffer, frame.buffer.buffer);
});

test("exact nonzero offsets, binary siblings and lifetime outside parser scope", async () => {
  const frame = encode(["before", bytes(), VSBuffer.wrap(bytes(size, 29)), "after", { ok: true }]);
  const allocation = new Uint8Array(frame.byteLength + 91);
  allocation.fill(0xa5);
  allocation.set(frame.buffer, 37);
  const result = (() =>
    decode(VSBuffer.wrap(allocation.subarray(37, 37 + frame.byteLength)), true))();
  await setImmediate();
  const first = result[1] as Uint8Array;
  const second = (result[2] as VSBuffer).buffer;
  assert.equal(first.buffer, allocation.buffer);
  assert.equal(second.buffer, allocation.buffer);
  assert.equal(first.byteOffset, 37 + 14); // array tag/count, string tag/length/body, binary tag/VQL
  assert.equal(second.byteOffset, first.byteOffset + size + 4);
  assert.equal(first.byteLength, size);
  assert.equal(second.byteLength, size);
  assert.deepEqual(first, bytes());
  assert.deepEqual(second, bytes(size, 29));
  assert.equal(result[0], "before");
  assert.equal(result[3], "after");
  assert.deepEqual(result[4], { ok: true });
  first[0] = 91;
  assert.equal(second[0], 29);
  assert.equal(allocation[36], 0xa5);
  assert.equal(allocation[allocation.length - 1], 0xa5);
});

test("retention fallbacks isolate small, metadata-heavy and oversized backing frames", () => {
  for (const value of [bytes(size - 1), ["x".repeat(size * 3), bytes()], bytes()]) {
    const encoded = encode(value);
    const frame =
      Array.isArray(value) || (value as Uint8Array).length < size
        ? encoded
        : (() => {
            const slab = new Uint8Array(size * 4);
            slab.set(encoded.buffer, 123);
            return VSBuffer.wrap(slab.subarray(123, 123 + encoded.byteLength));
          })();
    const decoded = decode(frame, true);
    const payload = Array.isArray(decoded) ? decoded[1] : decoded;
    assert.notEqual(payload.buffer, frame.buffer.buffer);
    frame.buffer.fill(0);
    assert.deepEqual(payload, bytes(payload.length));
  }
  const encoded = encode(bytes());
  const shared = new Uint8Array(new SharedArrayBuffer(encoded.byteLength));
  shared.set(encoded.buffer);
  const result = decode(VSBuffer.wrap(shared), true);
  assert.notEqual(result.buffer, shared.buffer);
});

test("retention allowance has an inclusive boundary and tiny siblings still copy", () => {
  for (const extra of [0, 1]) {
    const encoded = encode(bytes());
    const backing = new Uint8Array(2 * size + 4096 + extra);
    backing.set(encoded.buffer);
    const result = decode(VSBuffer.wrap(backing.subarray(0, encoded.byteLength)), true);
    assert.equal(result.buffer === backing.buffer, extra === 0);
  }
  const frame = encode([bytes(), bytes(3)]);
  const result = decode(frame, true);
  assert.equal(result[0].buffer, frame.buffer.buffer);
  assert.notEqual(result[1].buffer, frame.buffer.buffer);
});

test("strings/JSON keep semantics; malformed lengths never yield clamped views", () => {
  const value = ["hello", { nested: bytes(8) }, -1, -2147483648, 2147483647];
  assert.deepEqual(decode(encode(value), true), value);
  for (const borrow of [false, true]) {
    for (const data of [
      [2, 0x80],
      [2, 0x80, 0x80, 4, 1],
      [3, 0x80, 0x80, 4, 1],
      [2, 0xff, 0xff, 0xff, 0xff, 0x0f],
      [2, 0x80, 0x80, 0x80, 0x80, 0x10],
      [2, 0x80, 0x80, 0x80, 0x80, 0x80, 0],
    ])
      assert.throws(() => decode(VSBuffer.wrap(Uint8Array.from(data)), borrow), RangeError);
  }
  for (const length of [-1, 0.5, NaN, Infinity, 2]) {
    const reader = new BufferReader(VSBuffer.wrap(Uint8Array.of(77)), {
      borrowBinaryPayloads: true,
    });
    assert.throws(() => reader.readBuffer(length), RangeError);
    assert.equal(reader.read(1).buffer[0], 77); // failure does not advance
  }
  assert.throws(() => deserialize({ read: () => VSBuffer.wrap(Uint8Array.of(2)) }), RangeError);
});

test("MessagePort dispatch never enumerates bytes and accepts only exact flow controls", () => {
  let receive!: (event: { data: MessagePortPayload }) => void;
  const protocol = new MessagePortProtocol({
    addEventListener(_type, handler) { receive = handler; },
    removeEventListener() {},
    postMessage() {},
    start() {},
    close() {},
  });
  const frames: VSBuffer[] = [];
  const states: string[] = [];
  protocol.onMessage((frame) => frames.push(frame));
  protocol.onFlowState((state) => states.push(state));
  const frame = new Proxy(new Uint8Array(256 * 1024), {
    get(target, key) { return Reflect.get(target, key, target); },
    ownKeys() { throw new Error("Binary data was enumerated"); },
  });
  try {
    receive({ data: frame });
    const control = { __orvletRpcControl: "connection-flow-v1", state: "saturated" } as const;
    receive({ data: control });
    for (const data of [null, {}, [], new Uint16Array(2), { ...control, extra: 1 },
      { ...control, state: "paused" }, { ...control, __orvletRpcControl: "unknown" }]) {
      receive({ data: data as MessagePortPayload });
    }
    receive({ data: { ...control, state: "drained" } });
    assert.deepEqual(states, ["saturated", "drained"]);
    assert.equal(frames.length, 1);
    assert.equal(frames[0]!.buffer, frame);
  } finally {
    protocol.disconnect();
  }
});

test(
  "real MessagePort responses share receiver storage; requests, cancellation and events settle",
  { timeout: 10000 },
  async () => {
    const ports = new MessageChannel();
    const receiver = new MessagePortProtocol(ports.port1);
    const sender = new MessagePortProtocol(ports.port2);
    const frames: VSBuffer[] = [];
    const requests: VSBuffer[] = [];
    receiver.onMessage((frame) => frames.push(frame));
    sender.onMessage((frame) => requests.push(frame));
    const client = new ChannelClient(receiver);
    const server = new ChannelServer(sender, "test");
    let subscriptionRemoved = false;
    const events = new Emitter<Uint8Array>({
      onDidRemoveLastListener: () => {
        subscriptionRemoved = true;
      },
    });
    let completeLate!: (data: Uint8Array) => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let cancelled!: () => void;
    const cancellation = new Promise<void>((resolve) => {
      cancelled = resolve;
    });
    server.registerChannel("binary", {
      call: async (_ctx, command, arg, token) => {
        if (command === "late") {
          token.onCancellationRequested(cancelled);
          entered();
          return new Promise<Uint8Array>((resolve) => {
            completeLate = resolve;
          });
        }
        if (command === "error") throw new Error("expected error");
        if (arg) {
          assert.notEqual(arg.buffer, requests.at(-1)!.buffer.buffer);
          assert.deepEqual(arg, bytes());
        }
        return bytes();
      },
      listen: () => events.event,
    });
    try {
      const channel = client.getChannel("binary");
      const result = await channel.call<Uint8Array>("success", bytes());
      assert.equal(result.buffer, frames.at(-1)!.buffer.buffer);
      const original = result.slice();
      await assert.rejects(channel.call("error"), /expected error/);
      const cts = new CancellationTokenSource();
      const pending = channel.call("late", undefined, cts.token);
      const rejected = assert.rejects(pending, /Cancelled/);
      await started;
      cts.cancel();
      await rejected;
      await cancellation;
      completeLate(bytes(size, 88));
      // A following successful call proves the cancelled late response does not settle another ID.
      assert.deepEqual(await channel.call("success"), bytes());
      let deliver!: (data: Uint8Array) => void;
      const nextEvent = () =>
        new Promise<Uint8Array>((resolve) => {
          deliver = resolve;
        });
      const firstEvent = nextEvent();
      const subscription = channel.listen<Uint8Array>("data")((data) => deliver(data));
      // Round trip orders subscription admission before event emission.
      await channel.call("success");
      events.fire(bytes(size, 43));
      const retained = await firstEvent;
      assert.equal(retained.buffer, frames.at(-1)!.buffer.buffer);
      const secondEvent = nextEvent();
      events.fire(bytes(size, 55));
      const next = await secondEvent;
      assert.notEqual(next.buffer, retained.buffer);
      subscription.dispose();
      await channel.call("success");
      assert.equal(subscriptionRemoved, true);
      const disconnected = channel.call("late");
      const disconnectRejected = assert.rejects(disconnected, /ChannelClient disposed/);
      client.dispose();
      await disconnectRejected;
      server.dispose();
      receiver.disconnect();
      sender.disconnect();
      await setImmediate();
      assert.deepEqual(result, original);
      assert.deepEqual(retained, bytes(size, 43));
      assert.deepEqual(next, bytes(size, 55));
    } finally {
      client.dispose();
      server.dispose();
      ports.port1.close();
      ports.port2.close();
      events.dispose();
    }
  },
);

test("SocketProtocol complete fragmented frames survive subsequent frames and disposal", () => {
  const data = new Emitter<VSBuffer>();
  const protocol = new SocketProtocol({
    onData: data.event,
    onClose: Event.None,
    onEnd: Event.None,
    write: () => {},
    end: () => {},
    drain: async () => {},
    dispose: () => {},
  });
  const retained: Uint8Array[] = [];
  protocol.onMessage((frame) => {
    const result = decode(frame, true);
    assert.equal(result.buffer, frame.buffer.buffer);
    retained.push(result);
  });
  for (const seed of [17, 31]) {
    const wire = writeProtocolMessage(
      new ProtocolMessage(ProtocolMessageType.Regular, 0, 0, encode(bytes(size, seed))),
    );
    data.fire(wire.slice(0, 7));
    assert.equal(retained.length, seed === 17 ? 0 : 1);
    data.fire(wire.slice(7));
    wire.buffer.fill(0);
  }
  protocol.dispose();
  data.dispose();
  assert.deepEqual(retained[0], bytes());
  assert.deepEqual(retained[1], bytes(size, 31));
});
