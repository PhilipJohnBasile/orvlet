import assert from "node:assert/strict";
import { test } from "node:test";
import { requestProtocolClient } from "../src/orvlet-protocol/server-client-request.ts";
import type { ProtocolClientRequestOwner } from "../src/orvlet-protocol/server-operation-contracts.ts";

function fixture(answerOnSend?: number, reject = false) {
  let sent = 0;
  const owner: ProtocolClientRequestOwner = {
    pendingClientRequests: new Map(),
    disconnectError: () => undefined,
    nextRequestId: () => sent,
    cleanupClientRequest(pending) {
      clearTimeout(pending.timeout);
      clearTimeout(pending.reannounceTimer);
      pending.signal?.removeEventListener("abort", pending.abortHandler!);
      for (const key of pending.requestKeys) owner.pendingClientRequests.delete(key);
      pending.requestKeys.clear();
    },
    sink: () => (message) => {
      sent++;
      if (sent !== answerOnSend || !("id" in message)) return;
      const pending = owner.pendingClientRequests.get(String(message.id))!;
      owner.cleanupClientRequest(pending);
      if (reject) pending.reject(new Error("synthetic refusal"));
      else pending.resolve("approved");
    },
  };
  return { owner, sent: () => sent };
}

for (const answerOnSend of [1, 2]) {
  for (const rejected of [false, true]) {
    test(`a synchronous ${rejected ? "error" : "answer"} on announcement ${answerOnSend} stops recovery`, async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const { owner, sent } = fixture(answerOnSend, rejected);
      const promise = requestProtocolClient(owner, "interaction/requestPermission", {}, { parse: (value) => value }, { reannounceIntervalMs: 10 });
      const result = rejected ? assert.rejects(promise, /synthetic refusal/) : promise;
      if (answerOnSend === 2) t.mock.timers.tick(10);
      await result;
      t.mock.timers.tick(1_000);
      assert.equal(sent(), answerOnSend);
      assert.equal(owner.pendingClientRequests.size, 0);
    });
  }
}

test("unanswered recovery keeps registrations until cancellation, then clears every alias", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { owner, sent } = fixture();
  const controller = new AbortController();
  const promise = requestProtocolClient(owner, "interaction/requestPermission", {}, { parse: (value) => value }, { signal: controller.signal, reannounceIntervalMs: 10 });
  const rejected = assert.rejects(promise, /cancelled/);
  t.mock.timers.tick(10);
  assert.equal(sent(), 2);
  assert.equal(owner.pendingClientRequests.size, 2);
  controller.abort();
  await rejected;
  t.mock.timers.tick(1_000);
  assert.equal(sent(), 2);
  assert.equal(owner.pendingClientRequests.size, 0);
});

test("timeout settles once and disables recovery", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { owner, sent } = fixture();
  const promise = requestProtocolClient(owner, "interaction/requestPermission", {}, { parse: (value) => value }, { timeoutMs: 5, reannounceIntervalMs: 10 });
  const rejected = assert.rejects(promise, /timed out/);
  t.mock.timers.tick(5);
  await rejected;
  t.mock.timers.tick(1_000);
  assert.equal(sent(), 1);
  assert.equal(owner.pendingClientRequests.size, 0);
});
