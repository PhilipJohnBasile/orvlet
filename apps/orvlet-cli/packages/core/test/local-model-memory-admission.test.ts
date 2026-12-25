// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/local-model-memory-admission.test.ts
// Memory admission for local subagents (specs/local-model-agent-aids.md).
import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_LOCAL_MODEL_MEMORY_BYTES,
  LocalModelMemoryGate,
  localModelMemoryRequestFor,
  needsLocalModelMemoryAdmission,
  RECENT_ADMISSION_WINDOW_MS,
  SAME_MODEL_EXTRA_MEMORY_BYTES,
  type MemoryProbe,
  createAvailableMemoryReader,
  parseVmStatAvailableBytes,
} from "../src/runtime/local-model-memory-admission.ts";

const GIB = 1024 * 1024 * 1024;

function probe(freeGiB: number, totalGiB = 16): MemoryProbe & { free: number; time: number } {
  const state = {
    free: freeGiB * GIB,
    time: 1_000_000,
    freeBytes: () => state.free,
    totalBytes: () => totalGiB * GIB,
    now: () => state.time,
  };
  return state;
}

async function settled(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  void promise.then(
    () => (done = true),
    () => (done = true),
  );
  await new Promise((resolve) => setImmediate(resolve));
  return done;
}

test("only models served from this Mac are gated, and discovery memory is the estimate", () => {
  assert.equal(needsLocalModelMemoryAdmission({ loopbackEndpoint: true }), true);
  assert.equal(needsLocalModelMemoryAdmission({ loopbackEndpoint: false }), false);
  assert.equal(needsLocalModelMemoryAdmission({}), false);
  assert.equal(needsLocalModelMemoryAdmission(undefined), false);
  assert.deepEqual(
    localModelMemoryRequestFor({
      providerId: "ollama",
      modelId: "qwen",
      properties: { memoryBytes: 5 * GIB },
    } as never),
    { modelKey: "ollama/qwen", modelMemoryBytes: 5 * GIB },
  );
  const gate = new LocalModelMemoryGate(probe(64));
  assert.equal(gate.estimateBytes({ modelKey: "a" }), DEFAULT_LOCAL_MODEL_MEMORY_BYTES);
  assert.equal(gate.estimateBytes({ modelKey: "a", modelMemoryBytes: 3 * GIB }), 3 * GIB);
  assert.equal(gate.reserveBytes(), 2 * GIB);
  assert.equal(new LocalModelMemoryGate(probe(64, 128)).reserveBytes(), Math.floor(12.8 * GIB));
});

test("the first start always runs, even with little free memory", async () => {
  const gate = new LocalModelMemoryGate(probe(1));
  const ticket = await gate.admit({ modelKey: "a" });
  assert.equal(ticket.waited, false);
  assert.equal(gate.runningCount, 1);
  ticket.release();
  ticket.release();
  assert.equal(gate.runningCount, 0);
});

test("a start that does not fit waits, says so once, and runs when an earlier one finishes", async () => {
  const memory = probe(6);
  const gate = new LocalModelMemoryGate(memory, 60_000);
  const first = await gate.admit({ modelKey: "a", modelMemoryBytes: 4 * GIB });
  const waits: number[] = [];
  const second = gate.admit({
    modelKey: "b",
    modelMemoryBytes: 4 * GIB,
    onWaiting: (status) => waits.push(status.estimateBytes),
  });
  assert.equal(await settled(second), false);
  assert.deepEqual(waits, [4 * GIB]);
  assert.equal(gate.waitingCount, 1);
  memory.time += 5_000;
  first.release();
  const ticket = await second;
  assert.equal(ticket.waited, true);
  assert.equal(ticket.waitedMs, 5_000);
  assert.equal(waits.length, 1);
  ticket.release();
});

test("a start that fits runs at once; loading models admitted recently still count", async () => {
  const memory = probe(20);
  const gate = new LocalModelMemoryGate(memory, 60_000);
  const first = await gate.admit({ modelKey: "a", modelMemoryBytes: 8 * GIB });
  // 20 GiB free, 8 GiB still loading for "a": 12 GiB covers 8 GiB + 2 GiB reserve.
  const second = await gate.admit({ modelKey: "b", modelMemoryBytes: 8 * GIB });
  // 20 - 16 loading = 4 GiB does not cover another 8 GiB model.
  const third = gate.admit({ modelKey: "c", modelMemoryBytes: 8 * GIB });
  assert.equal(await settled(third), false);
  // Once the loads are older than the window, free memory is trusted as is.
  memory.time += RECENT_ADMISSION_WINDOW_MS + 1;
  gate.drain();
  const ticket = await third;
  assert.equal(ticket.waited, true);
  for (const each of [first, second, ticket]) each.release();
});

test("another start on a model already admitted only needs room for a parallel request", async () => {
  const memory = probe(4);
  const gate = new LocalModelMemoryGate(memory, 60_000);
  const first = await gate.admit({ modelKey: "same", modelMemoryBytes: 8 * GIB });
  memory.time += RECENT_ADMISSION_WINDOW_MS + 1;
  assert.equal(gate.estimateBytes({ modelKey: "same", modelMemoryBytes: 8 * GIB }), SAME_MODEL_EXTRA_MEMORY_BYTES);
  const second = await gate.admit({ modelKey: "same", modelMemoryBytes: 8 * GIB });
  assert.equal(second.waited, false);
  first.release();
  second.release();
});

test("waiting starts are admitted first in, first out, and re-checked on the timer", async () => {
  const memory = probe(3);
  const gate = new LocalModelMemoryGate(memory, 10);
  const first = await gate.admit({ modelKey: "a" });
  const order: string[] = [];
  let ticks = 0;
  const second = gate
    .admit({ modelKey: "b", onWaitTick: () => (ticks += 1) })
    .then((ticket) => (order.push("b"), ticket));
  const third = gate.admit({ modelKey: "c" }).then((ticket) => (order.push("c"), ticket));
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.ok(ticks >= 2, `ticks ${ticks}`);
  assert.deepEqual(order, []);
  memory.free = 64 * GIB;
  memory.time += RECENT_ADMISSION_WINDOW_MS + 1;
  const [b, c] = await Promise.all([second, third]);
  assert.deepEqual(order, ["b", "c"]);
  for (const each of [first, b, c]) each.release();
  assert.equal(gate.runningCount, 0);
  assert.equal(gate.waitingCount, 0);
});

test("cancelling a wait rejects it with the abort reason and lets the next start run", async () => {
  const memory = probe(3);
  const gate = new LocalModelMemoryGate(memory, 60_000);
  const first = await gate.admit({ modelKey: "a" });
  const controller = new AbortController();
  const cancelled = gate.admit({ modelKey: "b", signal: controller.signal });
  controller.abort(new Error("stopped by user"));
  await assert.rejects(cancelled, /stopped by user/);
  assert.equal(gate.waitingCount, 0);
  const aborted = new AbortController();
  aborted.abort(new Error("already stopped"));
  await assert.rejects(gate.admit({ modelKey: "c", signal: aborted.signal }), /already stopped/);
  first.release();
});

const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                  100000.
Pages active:                                800000.
Pages inactive:                              500000.
Pages speculative:                            20000.
Pages throttled:                                  0.
Pages wired down:                            300000.
Pages purgeable:                              30000.
Pages occupied by compressor:                100000.
`;

test("on macOS, reclaimable pages count as available memory, capped by wired and compressed memory", () => {
  const page = 16_384;
  const total = 2_000_000 * page;
  assert.equal(parseVmStatAvailableBytes(VM_STAT, total), (100_000 + 500_000 + 20_000 + 30_000) * page);
  // Never more than what is not wired or compressed.
  assert.equal(parseVmStatAvailableBytes(VM_STAT, 1_000_000 * page), (1_000_000 - 400_000) * page);
  assert.equal(parseVmStatAvailableBytes("no statistics", total), undefined);
});

test("the macOS reader samples vm_stat in the background and caches it", async () => {
  let clock = 0;
  let reads = 0;
  const read = createAvailableMemoryReader({
    platform: "darwin",
    readVmStat: async () => {
      reads += 1;
      return VM_STAT;
    },
    fallbackFreeBytes: () => 1,
    totalBytes: () => 2_000_000 * 16_384,
    now: () => clock,
  });
  // The first read answers at once from the fallback; the sample arrives asynchronously.
  assert.equal(read(), 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(read(), (100_000 + 500_000 + 20_000 + 30_000) * 16_384);
  assert.equal(reads, 1, "a fresh sample is reused");
  clock += 5_000;
  read();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 2);
  // Other platforms use os.freemem().
  assert.equal(createAvailableMemoryReader({ platform: "linux", fallbackFreeBytes: () => 7 })(), 7);
});
