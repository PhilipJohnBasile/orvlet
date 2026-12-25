// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/provider-slot-admission.test.ts
// Parallel request slots per provider (specs/local-model-agent-aids.md "Parallel request slots").
import assert from "node:assert/strict";
import test from "node:test";
import { ProviderSlotGate, providerSlotRequestFor } from "../src/runtime/provider-slot-admission.ts";

test("a provider without a limit is not gated", () => {
  assert.equal(providerSlotRequestFor({ providerId: "p" as never }), undefined);
  assert.equal(providerSlotRequestFor({ providerId: "p" as never, parallelRequestLimit: 0 }), undefined);
  assert.deepEqual(providerSlotRequestFor({ providerId: "p" as never, parallelRequestLimit: 2 }), {
    providerKey: "p",
    limit: 2,
  });
});

test("starts beyond the limit wait in order and start as slots are released", async () => {
  const gate = new ProviderSlotGate(Date.now, 60_000);
  const first = await gate.admit({ providerKey: "ollama", limit: 1 });
  const waits: number[] = [];
  const order: string[] = [];
  const second = gate.admit({ providerKey: "ollama", limit: 1, onWaiting: (status) => waits.push(status.position) });
  const third = gate.admit({ providerKey: "ollama", limit: 1, onWaiting: (status) => waits.push(status.position) });
  void second.then(() => order.push("second"));
  void third.then(() => order.push("third"));
  // Another provider is independent.
  const other = await gate.admit({ providerKey: "cloud", limit: 1 });
  assert.deepEqual(waits, [1, 2]);
  assert.equal(gate.waiting("ollama"), 2);
  first.release();
  first.release(); // idempotent
  const secondTicket = await second;
  assert.equal(secondTicket.waited, secondTicket.waitedMs > 0);
  assert.deepEqual(order, ["second"]);
  assert.equal(gate.running("ollama"), 1);
  secondTicket.release();
  (await third).release();
  assert.deepEqual(order, ["second", "third"]);
  assert.equal(gate.running("ollama"), 0);
  other.release();
});

test("cancelling a wait removes it and lets the next waiter through", async () => {
  const gate = new ProviderSlotGate(Date.now, 60_000);
  const held = await gate.admit({ providerKey: "p", limit: 1 });
  const controller = new AbortController();
  const cancelled = gate.admit({ providerKey: "p", limit: 1, signal: controller.signal });
  const next = gate.admit({ providerKey: "p", limit: 1 });
  controller.abort(new Error("stop"));
  await assert.rejects(cancelled, /stop/);
  assert.equal(gate.waiting("p"), 1);
  held.release();
  (await next).release();
  assert.equal(gate.running("p"), 0);
});

test("a limit of two admits two at once", async () => {
  const gate = new ProviderSlotGate(Date.now, 60_000);
  const a = await gate.admit({ providerKey: "p", limit: 2 });
  const b = await gate.admit({ providerKey: "p", limit: 2 });
  let started = false;
  const c = gate.admit({ providerKey: "p", limit: 2 }).then((ticket) => {
    started = true;
    return ticket;
  });
  await Promise.resolve();
  assert.equal(started, false);
  a.release();
  (await c).release();
  b.release();
  assert.equal(started, true);
});
