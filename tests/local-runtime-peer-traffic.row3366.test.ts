// Row 3366: the opt-in peer port traffic trace counts sizes and never changes or reads the messages.
import assert from "node:assert/strict";
import test from "node:test";
import { traceLocalRuntimePeerPort } from "../packages/desktop/src/host/localRuntimePeerTraffic.ts";

function fakePort() {
  const listeners: Array<(event: { data: Uint8Array }) => void> = [];
  const posted: Uint8Array[] = [];
  return {
    posted,
    deliver: (data: Uint8Array) => listeners.forEach((listener) => listener({ data })),
    port: {
      addEventListener: (_type: "message", listener: (event: { data: Uint8Array }) => void) => listeners.push(listener),
      removeEventListener: () => undefined,
      postMessage: (data: Uint8Array) => posted.push(data),
      start: () => undefined,
      close: () => undefined,
    },
  };
}

test("disabled: the port is returned unchanged", () => {
  const fake = fakePort();
  assert.equal(traceLocalRuntimePeerPort(fake.port as never, "owner", "/p", () => undefined, false), fake.port);
});

test("enabled: messages pass through unchanged and each second's counts and bytes are logged", async () => {
  const fake = fakePort();
  const logs: Array<{ message: string; details?: Record<string, unknown> }> = [];
  const traced = traceLocalRuntimePeerPort(fake.port as never, "peer", "/p", (message, details) => logs.push({ message, details }), true);
  const seen: Uint8Array[] = [];
  traced.addEventListener("message", (event) => seen.push(event.data as Uint8Array));
  const out = new Uint8Array(10);
  traced.postMessage(out);
  traced.postMessage(new Uint8Array(30));
  fake.deliver(new Uint8Array(7));
  assert.equal(fake.posted[0], out, "the posted buffer is the same object");
  assert.equal(seen.length, 1);
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  traced.close();
  assert.equal(logs.length, 1);
  assert.equal(logs[0]!.message, "[local-runtime] peer port traffic");
  const details = logs[0]!.details as { role: string; sent: { messages: number; bytes: number; maxMessageBytes: number }; received: { messages: number; bytes: number } };
  assert.equal(details.role, "peer");
  assert.deepEqual([details.sent.messages, details.sent.bytes, details.sent.maxMessageBytes], [2, 40, 30]);
  assert.deepEqual([details.received.messages, details.received.bytes], [1, 7]);
});
