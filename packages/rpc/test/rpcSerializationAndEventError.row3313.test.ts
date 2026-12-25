// Run with: pnpm exec tsx --test packages/rpc/test/rpcSerializationAndEventError.row3313.test.ts
// Row #3313 (specs/rpc-binary-response-ownership-row2842.md): verifies nested Buffer serialization
// before Buffer.prototype.toJSON(), single-pass bidirectional deserialization with borrowBinaryPayloads
// preserved, and ResponseType.EventError isolation on late/throwing event subscriptions.
import assert from "node:assert/strict";
import { MessageChannel } from "node:worker_threads";
import test from "node:test";
import { VSBuffer } from "../src/buffer.js";
import { ChannelClient } from "../src/channelClient.js";
import { ChannelServer } from "../src/channelServer.js";
import { RequestType, ResponseType } from "../src/channels.shared.js";
import { Emitter, Event } from "../src/foundation.js";
import { MessagePortProtocol, createQueuePair } from "../src/protocol.js";
import { ProxyChannel } from "../src/proxy-channel.js";
import { BufferReader, BufferWriter, deserialize, serialize } from "../src/serialization.js";

function encode(value: unknown): VSBuffer {
  const writer = new BufferWriter();
  serialize(writer, value);
  return writer.buffer;
}

function decode(frame: VSBuffer, borrowBinaryPayloads = false): any {
  return deserialize(new BufferReader(frame, { borrowBinaryPayloads }));
}

test("row #3313: nested Node Buffers serialize via base64 marker before Buffer.prototype.toJSON()", () => {
  const payloadSize = 64 * 1024;
  const archive = Buffer.alloc(payloadSize);
  for (let i = 0; i < payloadSize; i += 1) {
    archive[i] = (i * 73 + 19) & 0xff;
  }
  const nestedBuf = Buffer.from([0, 1, 2, 254, 255]);
  const arrayBuf = Buffer.from([10, 20, 30]);
  const plainU8 = new Uint8Array([40, 50, 60]);

  const encoded = encode({
    name: "skill-archive",
    archive,
    deep: { inner: nestedBuf },
    items: [arrayBuf, plainU8],
  });

  // Base64 overhead is ~1.33x (~87 KiB for 64 KiB); Buffer.prototype.toJSON() would expand ~3.6x (>220 KiB).
  assert.ok(
    encoded.byteLength < 100 * 1024,
    `expected compact base64 encoding (<100 KiB), got ${encoded.byteLength} bytes`,
  );

  const wireText = encoded.toString();
  assert.ok(wireText.includes("__orvlet_rpc_nested_uint8array_v1"));
  assert.ok(!wireText.includes('"type":"Buffer"'));

  const decoded = decode(encoded) as {
    name: string;
    archive: Uint8Array;
    deep: { inner: Uint8Array };
    items: [Uint8Array, Uint8Array];
  };

  assert.equal(decoded.name, "skill-archive");
  assert.ok(decoded.archive instanceof Uint8Array);
  assert.equal(decoded.archive.byteLength, payloadSize);
  assert.deepEqual(decoded.archive, new Uint8Array(archive));
  assert.ok(decoded.deep.inner instanceof Uint8Array);
  assert.deepEqual(decoded.deep.inner, new Uint8Array(nestedBuf));
  assert.ok(decoded.items[0] instanceof Uint8Array);
  assert.deepEqual(decoded.items[0], new Uint8Array(arrayBuf));
  assert.ok(decoded.items[1] instanceof Uint8Array);
  assert.deepEqual(decoded.items[1], plainU8);
});

test("row #3313: sliced Uint8Array and Buffer.subarray views with non-zero byteOffset serialize ONLY their slice", () => {
  const backingSize = 64 * 1024;
  const offset = 4096;
  const sliceLen = 16;
  const backingBuffer = Buffer.alloc(backingSize);
  backingBuffer.fill(0xaa, 0, offset);
  for (let i = 0; i < sliceLen; i += 1) {
    backingBuffer[offset + i] = i + 1;
  }
  backingBuffer.fill(0xbb, offset + sliceLen);

  const backingArrayBuffer = new ArrayBuffer(backingSize);
  const fullView = new Uint8Array(backingArrayBuffer);
  fullView.fill(0xcc, 0, offset);
  for (let i = 0; i < sliceLen; i += 1) {
    fullView[offset + i] = i + 33;
  }
  fullView.fill(0xdd, offset + sliceLen);

  const bufSlice = backingBuffer.subarray(offset, offset + sliceLen);
  const u8Slice = new Uint8Array(backingArrayBuffer, offset, sliceLen);
  assert.equal(bufSlice.byteOffset, offset);
  assert.equal(u8Slice.byteOffset, offset);

  // 1. Nested inside an object and nested array (JSON replacer path).
  const nestedEncoded = encode({ bufSlice, u8Slice, list: [bufSlice, u8Slice] });
  assert.ok(
    nestedEncoded.byteLength < 512,
    `sliced views must NOT serialize the 64 KiB backing ArrayBuffer (got ${nestedEncoded.byteLength} bytes)`,
  );
  const nestedDecoded = decode(nestedEncoded) as {
    bufSlice: Uint8Array;
    u8Slice: Uint8Array;
    list: [Uint8Array, Uint8Array];
  };
  assert.equal(nestedDecoded.bufSlice.byteLength, sliceLen);
  assert.deepEqual(nestedDecoded.bufSlice, new Uint8Array(bufSlice));
  assert.equal(nestedDecoded.u8Slice.byteLength, sliceLen);
  assert.deepEqual(nestedDecoded.u8Slice, new Uint8Array(u8Slice));
  assert.deepEqual(nestedDecoded.list[0], new Uint8Array(bufSlice));
  assert.deepEqual(nestedDecoded.list[1], new Uint8Array(u8Slice));

  // 2. Top-level binary DataType.Buffer path.
  const topBufEncoded = encode(bufSlice);
  assert.ok(topBufEncoded.byteLength < 64);
  assert.deepEqual(decode(topBufEncoded), new Uint8Array(bufSlice));

  const topU8Encoded = encode(u8Slice);
  assert.ok(topU8Encoded.byteLength < 64);
  assert.deepEqual(decode(topU8Encoded), new Uint8Array(u8Slice));
});

test("row #3313: bidirectional transport deserializes each body once and preserves borrowBinaryPayloads", async () => {
  const ports = new MessageChannel();
  const protoA = new MessagePortProtocol(ports.port1);
  const protoB = new MessagePortProtocol(ports.port2);

  const receivedAtA: VSBuffer[] = [];
  const receivedAtB: VSBuffer[] = [];
  protoA.onMessage((frame) => receivedAtA.push(frame));
  protoB.onMessage((frame) => receivedAtB.push(frame));

  // Attach BOTH ChannelClient and ChannelServer on BOTH sides of the same bidirectional protocol.
  const clientA = new ChannelClient(protoA);
  const serverA = new ChannelServer(protoA, "peer-a");
  const clientB = new ChannelClient(protoB);
  const serverB = new ChannelServer(protoB, "peer-b");

  const largeSize = 64 * 1024;
  const expectedBinary = Uint8Array.from({ length: largeSize }, (_, i) => (i * 29 + 7) & 0xff);

  serverB.registerChannel("sync", {
    call: async (_ctx, command, arg) => {
      if (command === "echoObject") {
        assert.ok(arg.archive instanceof Uint8Array);
        return { kind: "res-marker", echoSize: arg.archive.byteLength, reply: Buffer.from([9, 8, 7]) };
      }
      if (command === "binary") {
        // Server request decoding must remain isolated (copy, not borrowed).
        assert.notEqual(arg.buffer, receivedAtB.at(-1)!.buffer.buffer);
        assert.deepEqual(arg, expectedBinary);
        return expectedBinary;
      }
      throw new Error(`Unexpected command: ${command}`);
    },
    listen: () => Event.None,
  });

  let reqParseCount = 0;
  let resParseCount = 0;
  const originalJsonParse = JSON.parse;
  JSON.parse = ((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
    if (text.includes('"req-marker"')) reqParseCount += 1;
    if (text.includes('"res-marker"')) resParseCount += 1;
    return originalJsonParse(text, reviver);
  }) as typeof JSON.parse;

  try {
    const channel = clientA.getChannel("sync");
    const objectResult = await channel.call<{ kind: string; echoSize: number; reply: Uint8Array }>(
      "echoObject",
      { kind: "req-marker", archive: Buffer.from([1, 2, 3, 4]) },
    );

    assert.equal(objectResult.kind, "res-marker");
    assert.equal(objectResult.echoSize, 4);
    assert.ok(objectResult.reply instanceof Uint8Array);
    assert.deepEqual(objectResult.reply, new Uint8Array([9, 8, 7]));

    // Each side must only deserialize the body of message types it owns (1x, never 2x).
    assert.equal(reqParseCount, 1, "request body must be deserialized once (by ChannelServer only)");
    assert.equal(resParseCount, 1, "response body must be deserialized once (by ChannelClient only)");

    // Critical row-2842 preservation check: ChannelClient still borrows >=64 KiB binary response payloads.
    const binaryResult = await channel.call<Uint8Array>("binary", expectedBinary);
    assert.equal(binaryResult.buffer, receivedAtA.at(-1)!.buffer.buffer);
    assert.deepEqual(binaryResult, expectedBinary);
  } finally {
    JSON.parse = originalJsonParse;
    clientA.dispose();
    serverA.dispose();
    clientB.dispose();
    serverB.dispose();
    protoA.disconnect();
    protoB.disconnect();
    ports.port1.close();
    ports.port2.close();
  }
});

test("row #3313: foreign frame types skip body deserialization completely", () => {
  const clientInbox = new Emitter<VSBuffer>();
  const serverInbox = new Emitter<VSBuffer>();
  let clientReceived = 0;
  let serverReceived = 0;

  const clientProto = {
    send: (buffer: VSBuffer) => serverInbox.fire(buffer),
    onMessage: (listener: (e: VSBuffer) => void) =>
      clientInbox.event((msg) => {
        clientReceived += 1;
        listener(msg);
      }),
  };
  const serverProto = {
    send: (buffer: VSBuffer) => clientInbox.fire(buffer),
    onMessage: (listener: (e: VSBuffer) => void) =>
      serverInbox.event((msg) => {
        serverReceived += 1;
        listener(msg);
      }),
  };

  const client = new ChannelClient(clientProto);
  const server = new ChannelServer(serverProto, "ctx");

  try {
    const beforeClient = clientReceived;
    const beforeServer = serverReceived;

    // Craft a RequestType.Promise frame with intentionally truncated/corrupt body bytes.
    // ChannelClient must ignore it after reading the header without trying to deserialize the body.
    const reqHeaderWriter = new BufferWriter();
    serialize(reqHeaderWriter, [RequestType.Promise, 99, "chan", "cmd"]);
    const corruptBody = VSBuffer.wrap(Uint8Array.from([2, 0x80, 0x80, 4, 1]));
    const foreignReqFrame = VSBuffer.concat([reqHeaderWriter.buffer, corruptBody]);
    assert.doesNotThrow(() => serverProto.send(foreignReqFrame));
    assert.equal(clientReceived, beforeClient + 1);

    // Craft a ResponseType.PromiseSuccess frame with intentionally truncated/corrupt body bytes.
    // ChannelServer must ignore it after reading the header without trying to deserialize the body.
    const resHeaderWriter = new BufferWriter();
    serialize(resHeaderWriter, [ResponseType.PromiseSuccess, 99]);
    const foreignResFrame = VSBuffer.concat([resHeaderWriter.buffer, corruptBody]);
    assert.doesNotThrow(() => clientProto.send(foreignResFrame));
    assert.equal(serverReceived, beforeServer + 1);
  } finally {
    client.dispose();
    server.dispose();
    clientInbox.dispose();
    serverInbox.dispose();
  }
});

test("row #3313: ResponseType.EventError isolates throwing event subscriptions without crashing Host", async () => {
  const [clientProto, serverProto] = createQueuePair();
  const observedServerFrames: VSBuffer[] = [];
  clientProto.onMessage((msg) => observedServerFrames.push(msg));

  const client = new ChannelClient(clientProto);
  const server = new ChannelServer(serverProto, "host");
  const healthyEmitter = new Emitter<string>();

  server.registerChannel("terminal", {
    call: async (_ctx, command) => {
      if (command === "ping") return "pong";
      throw new Error(`Unknown command: ${command}`);
    },
    listen: (_ctx, event) => {
      if (event === "onClosedTerminalData") {
        throw new Error("Terminal already closed");
      }
      if (event === "onSubscribeThrow") {
        return () => {
          throw "non-error-subscribe-failure";
        };
      }
      if (event === "onHealthy") {
        return healthyEmitter.event;
      }
      throw new Error(`Event not found: ${event}`);
    },
  });

  const loggedErrors: unknown[][] = [];
  const originalConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    loggedErrors.push(args);
  };

  try {
    const channel = client.getChannel("terminal");

    // 1. Late subscription that throws an Error in channel.listen().
    const receivedClosed: unknown[] = [];
    const sub1 = channel.listen<string>("onClosedTerminalData")((value) => {
      receivedClosed.push(value);
    });

    // 2. Event whose returned subscribe function throws a non-Error value.
    const receivedSubThrow: unknown[] = [];
    const sub2 = channel.listen<string>("onSubscribeThrow")((value) => {
      receivedSubThrow.push(value);
    });

    // 3. ProxyChannel unknown event also turns into EventError cleanly.
    const proxiedServer = ProxyChannel.fromService({
      ping: () => "ok",
    });
    server.registerChannel("proxied", proxiedServer);
    const proxiedClient = ProxyChannel.toService<{
      ping(): Promise<string>;
      onMissingEvent: Event<string>;
    }>(client.getChannel("proxied"));
    const receivedMissing: unknown[] = [];
    const sub3 = proxiedClient.onMissingEvent((value) => {
      receivedMissing.push(value);
    });

    // 4. Pending subscription registered before registerChannel (flushPendingRequests path).
    const receivedPending: unknown[] = [];
    const sub4 = client.getChannel("late").listen<string>("onGone")((value) => {
      receivedPending.push(value);
    });
    server.registerChannel("late", {
      call: async () => "ok",
      listen: () => {
        throw new Error("Late resource gone");
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Verify Host stays alive: RPC calls and healthy event subscriptions continue working.
    assert.equal(await channel.call("ping"), "pong");
    assert.equal(await proxiedClient.ping(), "ok");

    let healthySub: { dispose(): void } | undefined;
    const healthyEvent = new Promise<string>((resolve) => {
      healthySub = channel.listen<string>("onHealthy")((value) => resolve(value));
    });
    // Round-trip orders EventListen admission on ChannelServer before emitting.
    await channel.call("ping");
    healthyEmitter.fire("hello-after-event-error");
    assert.equal(await healthyEvent, "hello-after-event-error");

    // Verify no EventError payload leaked into any subscriber callback.
    assert.deepEqual(receivedClosed, []);
    assert.deepEqual(receivedSubThrow, []);
    assert.deepEqual(receivedMissing, []);
    assert.deepEqual(receivedPending, []);

    // Verify wire frames emitted ResponseType.EventError (205) for all 4 failures.
    const eventErrorFrames = observedServerFrames
      .map((frame) => {
        const reader = new BufferReader(frame);
        const header = deserialize(reader);
        const body = deserialize(reader);
        return { header, body };
      })
      .filter(({ header }) => Array.isArray(header) && header[0] === ResponseType.EventError);

    assert.equal(eventErrorFrames.length, 4);
    assert.equal(eventErrorFrames[0]!.body.message, "Terminal already closed");
    assert.equal(eventErrorFrames[1]!.body.message, "non-error-subscribe-failure");
    assert.equal(eventErrorFrames[1]!.body.name, "Error");
    assert.equal(eventErrorFrames[2]!.body.message, "Event not found: onMissingEvent");
    assert.equal(eventErrorFrames[3]!.body.message, "Late resource gone");

    // Verify client logged all 4 failures and left no dangling activeRequests on server.
    assert.equal(loggedErrors.length, 4);
    const serverActiveCount = (
      server as unknown as { activeRequests: Map<number, unknown> }
    ).activeRequests.size;
    assert.equal(serverActiveCount, 1, "only the healthy subscription should remain active on server");

    // Disposing failed subscriptions afterward must remain a safe no-op.
    assert.doesNotThrow(() => {
      sub1.dispose();
      sub2.dispose();
      sub3.dispose();
      sub4.dispose();
      healthySub!.dispose();
    });
    await channel.call("ping");
    assert.equal(
      (server as unknown as { activeRequests: Map<number, unknown> }).activeRequests.size,
      0,
    );
  } finally {
    console.error = originalConsoleError;
    healthyEmitter.dispose();
    client.dispose();
    server.dispose();
  }
});

test("row #3313: EventError propagates structured error fields, survives circular details, and releases re-entrant/invalid disposables", async () => {
  const clientInbox = new Emitter<VSBuffer>();
  const serverInbox = new Emitter<VSBuffer>();
  const clientProto = {
    send: (buffer: VSBuffer) => serverInbox.fire(buffer),
    onMessage: clientInbox.event,
  };
  const serverProto = {
    send: (buffer: VSBuffer) => clientInbox.fire(buffer),
    onMessage: serverInbox.event,
  };

  const client = new ChannelClient(clientProto);
  const server = new ChannelServer(serverProto, "host");

  let reentrantDisposed = false;

  server.registerChannel("events", {
    call: async () => "alive",
    listen: (_ctx, event) => {
      if (event === "onStructuredError") {
        const err = Object.assign(new Error("Terminal gone"), {
          code: "TERMINAL_CLOSED",
          kind: "resource-ended",
          status: 410,
          detail: "pty exited",
          details: { ptyId: "pty-9" },
          taskId: "task-42",
          traceId: "trace-99",
        });
        throw err;
      }
      if (event === "onCircularError") {
        const circular: Record<string, unknown> = {};
        circular.self = circular;
        throw Object.assign(new Error("Circular metadata failure"), { details: circular });
      }
      if (event === "onNotSubscribable") {
        return "not-a-function" as unknown as Event<any>;
      }
      if (event === "onMissingDisposable") {
        return (() => undefined) as unknown as Event<any>;
      }
      if (event === "onReentrantDispose") {
        return ((listener: (v: string) => void) => {
          // Synchronously fire an event; the peer sends EventDispose before this returns its disposable.
          listener("sync-first");
          return {
            dispose() {
              reentrantDisposed = true;
            },
          };
        }) as Event<any>;
      }
      return Event.None;
    },
  });

  const loggedErrors: unknown[][] = [];
  const originalConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    loggedErrors.push(args);
  };

  try {
    const channel = client.getChannel("events");

    // 1. Structured error details propagate cleanly to ChannelClient.
    channel.listen("onStructuredError")(() => {
      assert.fail("EventError must not invoke normal listener");
    });
    const structuredLogged = loggedErrors.at(-1)?.[1] as Error & Record<string, unknown>;
    assert.ok(structuredLogged instanceof Error);
    assert.equal(structuredLogged.message, "Terminal gone");
    assert.equal(structuredLogged.code, "TERMINAL_CLOSED");
    assert.equal(structuredLogged.kind, "resource-ended");
    assert.equal(structuredLogged.status, 410);
    assert.equal(structuredLogged.detail, "pty exited");
    assert.deepEqual(structuredLogged.details, { ptyId: "pty-9" });
    assert.equal(structuredLogged.taskId, "task-42");
    assert.equal(structuredLogged.traceId, "trace-99");

    // 2. Non-serializable circular error.details falls back cleanly without crashing Host.
    assert.doesNotThrow(() => {
      channel.listen("onCircularError")(() => {
        assert.fail("EventError must not invoke normal listener");
      });
    });
    const circularLogged = loggedErrors.at(-1)?.[1] as Error;
    assert.equal(circularLogged.message, "Circular metadata failure");

    // 3. Non-function listen result and missing disposable return both emit EventError and leak nothing.
    channel.listen("onNotSubscribable")(() => {});
    channel.listen("onMissingDisposable")(() => {});
    assert.equal(loggedErrors.length, 4);

    // 4. Re-entrant EventDispose during synchronous subscribe disposes the returned disposable immediately.
    const reentrantId = 777;
    const seen: string[] = [];
    const intercept = clientInbox.event((frame) => {
      const reader = new BufferReader(frame);
      const header = deserialize(reader);
      if (Array.isArray(header) && header[0] === ResponseType.EventFire && header[1] === reentrantId) {
        seen.push(deserialize(reader));
        const disposeWriter = new BufferWriter();
        serialize(disposeWriter, [RequestType.EventDispose, reentrantId]);
        serialize(disposeWriter, undefined);
        clientProto.send(disposeWriter.buffer);
      }
    });
    const listenWriter = new BufferWriter();
    serialize(listenWriter, [RequestType.EventListen, reentrantId, "events", "onReentrantDispose"]);
    serialize(listenWriter, undefined);
    clientProto.send(listenWriter.buffer);
    intercept.dispose();

    assert.deepEqual(seen, ["sync-first"]);
    assert.equal(reentrantDisposed, true, "re-entrantly disposed subscription must release its returned disposable");

    // Verify server has ZERO dangling active requests and remains healthy.
    assert.equal(
      (server as unknown as { activeRequests: Map<number, unknown> }).activeRequests.size,
      0,
    );
    assert.equal(await channel.call("ping"), "alive");
  } finally {
    console.error = originalConsoleError;
    client.dispose();
    server.dispose();
    clientInbox.dispose();
    serverInbox.dispose();
  }
});
