// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/contentRejectedWireFaults.test.ts
// specs/dynamic-workflows.md "Content-rejected wire frames": a frame that fails schema validation
// triggers one forced snapshot, then stops with fault.subscription.contentRejected instead of looping.
import assert from "node:assert/strict";
import test from "node:test";
import {
  isDeterministicContentFault,
  SUBSCRIPTION_CONTENT_REJECTED,
  WIRE_FAULT_INVALID_PAYLOAD,
} from "@orvlet/shared/orvlet-protocol-v4";
import { ConversationProjectionStore } from "../src/v4/conversationProjectionStore.js";
import { SessionsIndexStore } from "../src/v4/sessionsIndexStore.js";

type Fault = {
  topic: string;
  subscriptionId: string;
  reasonCode?: string;
  deliveryKind?: "initial" | "online" | "recovery";
};

function createFakeTransport(topic: string) {
  const faultListeners = new Set<(fault: Fault) => void>();
  const calls = { subscribe: 0, resync: [] as Array<{ forceSnapshot?: boolean }> };
  const base = {
    async subscribe() {
      calls.subscribe += 1;
      return { ack: { subscriptionId: `sub-${calls.subscribe}`, mode: "snapshot" as const, logEpoch: "e1" } };
    },
    activate() {},
    async resync(params: { subscriptionId: string; forceSnapshot?: boolean }) {
      calls.resync.push({ forceSnapshot: params.forceSnapshot });
      return { ack: { subscriptionId: params.subscriptionId, mode: "snapshot" as const, logEpoch: "e1" } };
    },
    async unsubscribe() {},
    onFrame() {
      return () => {};
    },
    onAssemblyFault(listener: (fault: Fault) => void) {
      faultListeners.add(listener);
      return () => faultListeners.delete(listener);
    },
    onRuntimeRestart() {
      return () => {};
    },
  };
  const transport = new Proxy(base, {
    get(target, key) {
      if (key in target) return target[key as keyof typeof target];
      if (key === "then" || key === "onRuntimeLifecycle" || typeof key === "symbol") return undefined;
      return async () => {
        throw new Error(`unexpected transport call: ${String(key)}`);
      };
    },
  });
  const fault = (subscriptionId: string, reasonCode: string, deliveryKind: Fault["deliveryKind"]) => {
    for (const listener of faultListeners) listener({ topic, subscriptionId, reasonCode, deliveryKind });
  };
  return { transport, calls, fault };
}

const flush = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

test("only a schema rejection is a deterministic content fault", () => {
  assert.equal(isDeterministicContentFault(WIRE_FAULT_INVALID_PAYLOAD), true);
  assert.equal(isDeterministicContentFault("proto.frameAssemblyInvalidJson"), false);
  assert.equal(isDeterministicContentFault("proto.frameAssemblyChecksumMismatch"), false);
  assert.equal(isDeterministicContentFault(undefined), false);
});

test("tasks index: a content fault forces one snapshot, then stops without resubscribing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { transport, calls, fault } = createFakeTransport("sessions-index/w1");
  const store = new SessionsIndexStore();
  await store.connect(transport as never);
  await flush();
  assert.equal(calls.subscribe, 1);

  fault("sub-1", WIRE_FAULT_INVALID_PAYLOAD, "online");
  await flush();
  assert.deepEqual(calls.resync, [{ forceSnapshot: true }], "skips resume, forces a snapshot");

  fault("sub-1", WIRE_FAULT_INVALID_PAYLOAD, "recovery");
  await flush();
  assert.equal(store.getStatus(), "error");
  t.mock.timers.tick(120_000);
  await flush();
  assert.equal(calls.subscribe, 1, "no backoff resubscription loop");
  assert.equal(calls.resync.length, 1);
});

test("tasks index: a transient fault that fails keeps its backoff resubscription", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { transport, calls, fault } = createFakeTransport("sessions-index/w1");
  const store = new SessionsIndexStore();
  await store.connect(transport as never);
  await flush();

  fault("sub-1", "proto.frameAssemblyChecksumMismatch", "online");
  await flush();
  fault("sub-1", "proto.frameAssemblyChecksumMismatch", "recovery");
  await flush();
  assert.equal(store.getStatus(), "error");
  t.mock.timers.tick(5_000);
  await flush();
  assert.equal(calls.subscribe, 2, "transient failures still resubscribe after the backoff");
});

test("conversation: a content fault forces one snapshot, then fails with contentRejected", async () => {
  const topic = "conversation/s1";
  const { transport, calls, fault } = createFakeTransport(topic);
  const store = new ConversationProjectionStore(topic, transport as never);
  try {
    await store.connect();
    await flush();
    assert.equal(store.getState().subscriptionId, "sub-1");

    fault("sub-1", WIRE_FAULT_INVALID_PAYLOAD, "online");
    await flush();
    assert.deepEqual(calls.resync, [{ forceSnapshot: true }]);

    fault("sub-1", WIRE_FAULT_INVALID_PAYLOAD, "recovery");
    await flush();
    assert.equal(store.getState().status, "error");
    assert.equal(store.getState().lastError, SUBSCRIPTION_CONTENT_REJECTED);
  } finally {
    store.close?.();
  }
});

test("conversation: a transient fault keeps the recoveryFailed code", async () => {
  const topic = "conversation/s2";
  const { transport, fault } = createFakeTransport(topic);
  const store = new ConversationProjectionStore(topic, transport as never);
  try {
    await store.connect();
    await flush();
    fault("sub-1", "proto.frameAssemblyChecksumMismatch", "online");
    await flush();
    fault("sub-1", "proto.frameAssemblyChecksumMismatch", "recovery");
    await flush();
    assert.equal(store.getState().lastError, "fault.subscription.recoveryFailed");
  } finally {
    store.close?.();
  }
});
