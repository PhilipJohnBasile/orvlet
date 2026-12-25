// Row 1628 (specs/unified-memory-lease-broker.md): the Main-owned unified-memory lease broker,
// driven against a scripted world: a fake process table, phys_footprint readings and system
// available memory, a fake Ollama HTTP API behind the real Ollama adapter, and a fake engine
// supervisor behind the real Orvlet Engine adapter. Time is virtual. No real engine, model,
// process signal or network is used.
//
// Run with: pnpm exec tsx --test tests/memory-lease-broker-row1628.test.ts
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  DEFAULT_MEMORY_LEASE_SETTINGS,
  memoryLeaseHostRequestSchema,
  normalizeMemoryLeaseBaseUrl,
  type MemoryLeaseEvent,
  type MemoryLeaseHostResult,
} from "../packages/shared/src/memory-lease-broker.ts";
import { hostOrvletEngineRequestSchema } from "../packages/shared/src/orvlet-engine.ts";
import { createMemoryLeaseBroker, type MemoryLeaseBroker } from "../packages/desktop/src/main/memoryLease/memoryLeaseBroker.ts";
import { createEnrolledEngineAdapter, createOrvletEngineAdapter, ollamaModelName } from "../packages/desktop/src/main/memoryLease/memoryLeaseEngines.ts";
import { parsePsTable, parseTopFootprints, parseTopMemory, parseVmStat, type MemoryLeaseProbe, type ProbeProcessRow } from "../packages/desktop/src/main/memoryLease/memoryLeaseProbe.ts";
import { decide } from "../packages/desktop/src/main/memoryLease/memoryLeasePolicy.ts";
import { createMemoryLeaseEventLog, createMemoryLeaseStore } from "../packages/desktop/src/main/memoryLease/memoryLeaseStore.ts";
import { createProviderRequestAuthResolver } from "../packages/services/src/model-provider/providerRequestAuth.ts";

const GIB = 1024 ** 3;
const OLLAMA_URL = "http://127.0.0.1:11500";
const QWEN = "orvlet-test-qwen30b:latest";
const LLAMA = "orvlet-test-llama1b:latest";
const ENGINE_MODEL = "bartowski/Llama-3.2-1B-Instruct-GGUF/Llama-3.2-1B-Instruct-Q4_K_M.gguf";

/** The scripted machine: processes, footprints and what each engine holds. */
class World {
  clock = 1_000_000;
  available = 60 * GIB;
  readonly total = 128 * GIB;
  readonly rows = new Map<number, ProbeProcessRow & { bytes: number }>();
  readonly listeners = new Map<number, number>();
  /** Ollama: loaded model → runner pid. */
  readonly ollamaLoaded = new Map<string, number>();
  readonly ollamaSizes = new Map<string, number>([[QWEN, 18 * GIB], [LLAMA, 1 * GIB]]);
  ollamaUnloads: string[] = [];
  /** Memory-mapped model bytes phys_footprint does not count; Ollama's /api/ps still reports them. */
  readonly ollamaMapped = new Map<string, number>();
  /** When false, Ollama answers the unload but its runner keeps the memory (a stuck release). */
  ollamaFrees = true;
  nextPid = 5000;
  engine = {
    state: { process: "running", pid: 4000, generation: 1 } as Record<string, unknown> & { status?: Record<string, unknown>; activity?: { generating: boolean; outputTokens: number } },
    unloads: 0,
  };

  constructor() {
    this.spawn(100, 1, "/usr/local/bin/ollama", 20 * 1024 ** 2, 11500);
    this.spawn(4000, 1, "/Applications/Orvlet.app/Contents/Resources/orvlet-engine/orvlet-engine", 200 * 1024 ** 2);
  }

  spawn(pid: number, ppid: number, command: string, bytes: number, port?: number, startTime = "Tue Oct 20 08:00:00 2026"): number {
    this.rows.set(pid, { pid, ppid, uid: 501, startTime, command, bytes });
    if (port) this.listeners.set(port, pid);
    return pid;
  }

  kill(pid: number): void {
    this.rows.delete(pid);
  }

  /** Loads a model in Ollama: a runner child of the server takes its memory. */
  ollamaLoad(model: string, bytes: number): void {
    const pid = this.spawn(this.nextPid++, 100, "/Applications/Ollama.app/Contents/Resources/llama-server", bytes);
    this.ollamaLoaded.set(model, pid);
    this.available -= bytes;
  }

  engineLoad(model: string, bytes: number): void {
    this.engine.state = { ...this.engine.state, status: { state: "ready", model: { id: model, name: model, format: "gguf", contextTokens: 4096, weightsBytes: bytes, loadedAt: 0, loadSeconds: 1, supportsTools: false } } };
    this.rows.get(4000)!.bytes += bytes;
    this.available -= bytes;
  }

  probe(): MemoryLeaseProbe {
    return {
      uid: 501,
      processTable: async () => [...this.rows.values()].map(({ bytes: _bytes, ...row }) => row),
      footprints: async () => new Map([...this.rows.values()].map((row) => [row.pid, { bytes: row.bytes, name: row.command.split("/").pop()! }])),
      systemMemory: async () => ({ availableBytes: this.available, totalBytes: this.total }),
      listeningPid: async (port) => (this.rows.has(this.listeners.get(port) ?? -1) ? this.listeners.get(port) : undefined),
    };
  }

  /** The Ollama HTTP API the real adapter calls. */
  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (!this.rows.has(100)) throw new Error("connection refused");
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    if (url.pathname === "/api/ps") {
      return json({ models: [...this.ollamaLoaded].map(([name, pid]) => ({ name, model: name, size: (this.rows.get(pid)?.bytes ?? 0) + (this.ollamaMapped.get(name) ?? 0) })) });
    }
    if (url.pathname === "/api/tags") return json({ models: [...this.ollamaSizes].map(([name, size]) => ({ name, size })) });
    if (url.pathname === "/api/generate" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { model: string; keep_alive?: number };
      assert.equal(body.keep_alive, 0, "the broker only ever asks Ollama to unload");
      this.ollamaUnloads.push(ollamaModelName(body.model));
      const pid = this.ollamaLoaded.get(ollamaModelName(body.model));
      if (pid !== undefined && this.ollamaFrees) {
        this.available += this.rows.get(pid)!.bytes + (this.ollamaMapped.get(ollamaModelName(body.model)) ?? 0);
        this.ollamaMapped.delete(ollamaModelName(body.model));
        this.kill(pid);
        this.ollamaLoaded.delete(ollamaModelName(body.model));
      }
      return json({ done: true, done_reason: "unload" });
    }
    return new Response("not found", { status: 404 });
  };

  supervisor() {
    return {
      state: () => this.engine.state as never,
      unload: async () => {
        this.engine.unloads += 1;
        const model = this.engine.state.status?.model as { weightsBytes: number } | undefined;
        if (model) {
          this.rows.get(4000)!.bytes -= model.weightsBytes;
          this.available += model.weightsBytes;
        }
        this.engine.state = { ...this.engine.state, status: { state: "idle" } };
        return this.engine.state;
      },
      listModelsIfRunning: async () => [{ id: ENGINE_MODEL, sizeBytes: 1 * GIB }],
      onStateChange: () => () => {},
    };
  }
}

interface Fixture {
  world: World;
  broker: MemoryLeaseBroker;
  directory: string;
  events(): Promise<MemoryLeaseEvent[]>;
  pump<T>(promise: Promise<T>, until?: () => boolean): Promise<T>;
  restart(): Promise<MemoryLeaseBroker>;
}

async function fixture(t: TestContext, world = new World(), options: { spawnEngine?: Parameters<typeof createMemoryLeaseBroker>[0]["spawnEngine"] } = {}): Promise<Fixture> {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-memory-leases-"));
  const make = async () => {
    const broker = createMemoryLeaseBroker({
      store: createMemoryLeaseStore(directory),
      log: await createMemoryLeaseEventLog(directory, { now: () => world.clock }),
      probe: world.probe(),
      orvletEngine: createOrvletEngineAdapter(world.supervisor()),
      adapterFor: (enrollment) => createEnrolledEngineAdapter(enrollment, { fetch: world.fetch, listeningPid: (port) => world.probe().listeningPid(port) }),
      now: () => world.clock,
      sleep: async (ms) => {
        world.clock += ms;
        await new Promise((resolve) => setImmediate(resolve));
      },
      autoTick: false,
      ...(options.spawnEngine ? { spawnEngine: options.spawnEngine } : {}),
    });
    await broker.start();
    return broker;
  };
  const value: Fixture = {
    world,
    broker: await make(),
    directory,
    events: async () => (await readFile(join(directory, "events.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as MemoryLeaseEvent),
    async pump(promise, until) {
      let done = false;
      void promise.then(() => (done = true), () => (done = true));
      for (let round = 0; round < 400 && !(done && (until?.() ?? true)); round += 1) {
        await value.broker.evaluate();
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.ok(done, "the request settled");
      return promise;
    },
    async restart() {
      await value.broker.dispose();
      value.broker = await make();
      return value.broker;
    },
  };
  t.after(async () => {
    await value.broker.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  return value;
}

/** Polls (real time) while driving decisions, for steps that include file writes. */
async function waitFor(f: Fixture, condition: () => Promise<boolean> | boolean, what: string): Promise<void> {
  for (let round = 0; round < 200; round += 1) {
    if (await condition()) return;
    await f.broker.evaluate();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${what}`);
}
const waiterReason = async (f: Fixture) => (await f.broker.status()).waiters[0]?.reason ?? "";

async function enrollOllama(f: Fixture): Promise<string> {
  const status = await f.broker.enroll({ label: "Ollama", runtime: "ollama", baseUrl: OLLAMA_URL });
  return status.engines.find((engine) => engine.baseUrl === OLLAMA_URL)!.id;
}

const ollamaRequest = (model: string, priority: "foreground" | "interactive" | "batch" = "interactive") =>
  ({ engine: { kind: "endpoint" as const, baseUrl: "http://localhost:11500/" }, model, priority });
const engineRequest = (priority: "foreground" | "interactive" | "batch" = "foreground") => ({ engine: { kind: "orvlet-engine" as const }, model: ENGINE_MODEL, priority });

/** Ollama holds qwen30b under an interactive lease, measured, and is idle; available memory is tight. */
async function ollamaHoldsQwen(f: Fixture): Promise<MemoryLeaseHostResult> {
  await enrollOllama(f);
  await f.broker.updateSettings({ headroomBytes: 8 * GIB });
  f.world.available = 30 * GIB;
  const granted = await f.pump(f.broker.acquireForHost(ollamaRequest("orvlet-test-qwen30b")));
  assert.equal(granted.outcome, "granted");
  f.world.ollamaLoad(QWEN, 20 * GIB); // available 10 GiB
  f.world.available = 5 * GIB;
  await f.broker.evaluate();
  f.world.clock += 20_000; // past the drain grace: idle
  return granted;
}

test("nothing enrolled: the broker stays out of the way and never samples", async (t) => {
  const world = new World();
  let probes = 0;
  const probe = world.probe();
  const counting: MemoryLeaseProbe = { ...probe, processTable: async () => (probes++, probe.processTable()) };
  const directory = await mkdtemp(join(tmpdir(), "orvlet-memory-leases-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const broker = createMemoryLeaseBroker({ store: createMemoryLeaseStore(directory), log: await createMemoryLeaseEventLog(directory), probe: counting, orvletEngine: createOrvletEngineAdapter(world.supervisor()), adapterFor: () => { throw new Error("no enrollment"); }, autoTick: false });
  await broker.start();
  t.after(() => broker.dispose());
  const result = await broker.acquireForHost(engineRequest());
  assert.equal(result.outcome, "not-enrolled");
  assert.equal((await broker.acquireForHost(ollamaRequest("x"))).outcome, "not-enrolled");
  assert.equal(probes, 0);
});

test("1: a foreground Orvlet Engine request drains the idle external engine through its own unload and waits for measured release", async (t) => {
  const f = await fixture(t);
  await ollamaHoldsQwen(f);
  const status = await f.broker.status();
  const ollamaLease = status.leases.find((lease) => lease.model === "orvlet-test-qwen30b")!;
  assert.equal(ollamaLease.sizeSource, "measured", "the size came from the runner's footprint growth");
  assert.equal(ollamaLease.sizeBytes, 20 * GIB);

  const result = await f.pump(f.broker.acquireForHost(engineRequest()));
  assert.equal(result.outcome, "granted");
  assert.deepEqual(f.world.ollamaUnloads, [QWEN], "Ollama was asked to unload with keep_alive 0");
  const types = (await f.events()).map((event) => event.type);
  const order = ["request", "drain", "unload", "release", "grant"].map((type) => types.lastIndexOf(type));
  assert.deepEqual([...order].sort((a, b) => a - b), order, `events in order: ${types.join(", ")}`);
  const wait = types.lastIndexOf("wait");
  assert.ok(wait > order[0]! && wait < order[4]!, "the request waited, with a reason, until the grant");
  const release = (await f.events()).findLast((event) => event.type === "release")!;
  assert.equal(release.measurement, "phys_footprint");
  assert.ok(release.footprintBeforeBytes! - release.footprintAfterBytes! >= 19 * GIB, "the footprint dropped");
  const grant = (await f.events()).findLast((event) => event.type === "grant")!;
  assert.equal(grant.reason, "handoff after measured release");
  assert.ok(grant.availableBytes! >= 1.2 * GIB + 8 * GIB, "granted only after available memory recovered");
  assert.equal((await f.broker.status()).counts.handoffs, 1);
});

test("1b: a holder whose footprint growth understates its model (memory-mapped weights) is sized by the engine's claim, so a foreground request drains it", async (t) => {
  const f = await fixture(t);
  await enrollOllama(f);
  await f.broker.updateSettings({ headroomBytes: 8 * GIB });
  f.world.available = 30 * GIB;
  assert.equal((await f.pump(f.broker.acquireForHost(ollamaRequest("orvlet-test-qwen30b")))).outcome, "granted");
  // The runner's phys_footprint grows by 0.5 GiB; Ollama reports 18 GiB resident (mapped GGUF).
  f.world.ollamaLoad(QWEN, 0.5 * GIB);
  f.world.ollamaMapped.set(QWEN, 17.5 * GIB);
  f.world.available = 7 * GIB; // the mapped pages are not available either; the engine needs 1.2 + 8 GiB
  await f.broker.evaluate();
  const lease = (await f.broker.status()).leases.find((entry) => entry.model === "orvlet-test-qwen30b")!;
  assert.equal(lease.sizeSource, "engine-claim");
  assert.equal(lease.sizeBytes, 18 * GIB);
  f.world.clock += 20_000; // idle
  const result = await f.pump(f.broker.acquireForHost(engineRequest()));
  assert.equal(result.outcome, "granted");
  assert.deepEqual(f.world.ollamaUnloads, [QWEN], "the foreground request drained Ollama instead of being granted over budget");
  const grant = (await f.events()).findLast((event) => event.type === "grant")!;
  assert.equal(grant.reason, "handoff after measured release");
});

test("2: a batch request for the external model waits with a reason naming the busy holder and is served after the foreground work ends", async (t) => {
  const f = await fixture(t);
  await ollamaHoldsQwen(f);
  assert.equal((await f.pump(f.broker.acquireForHost(engineRequest()))).outcome, "granted");
  f.world.engineLoad(ENGINE_MODEL, 1 * GIB);
  f.world.engine.state = { ...f.world.engine.state, activity: { generating: true, outputTokens: 3 } };
  await f.broker.evaluate();
  // Just short of room for qwen30b (21.6 GB estimate + 8 GB headroom) until the engine's 1 GB is freed.
  f.world.available = 29 * GIB;

  let settled = false;
  const batch = f.broker.acquireForHost(ollamaRequest("orvlet-test-qwen30b", "batch"));
  void batch.then(() => (settled = true));
  await waitFor(f, async () => /busy with foreground work/u.test(await waiterReason(f)), "the batch request to wait");
  assert.equal(settled, false, "the batch request waits");
  assert.match(await waiterReason(f), /Orvlet Engine \(.*\), which is busy with foreground work/u);
  assert.equal(f.world.engine.unloads, 0, "a lower request never drains a busy higher holder");

  f.world.engine.state = { ...f.world.engine.state, activity: { generating: false, outputTokens: 40 } };
  f.world.clock += 15_000;
  const served = await f.pump(batch);
  assert.equal(served.outcome, "granted");
  assert.equal(f.world.engine.unloads, 1, "the Orvlet Engine unloaded at its turn boundary");
});

test("3: alternating equal-priority requests inside the window do not ping-pong a busy holder", async (t) => {
  const f = await fixture(t);
  await enrollOllama(f);
  await f.broker.updateSettings({ headroomBytes: 8 * GIB, orvletEngineRank: 5 }); // the user ranked Ollama first
  f.world.available = 30 * GIB;
  assert.equal((await f.pump(f.broker.acquireForHost(ollamaRequest("orvlet-test-qwen30b")))).outcome, "granted");
  f.world.ollamaLoad(QWEN, 20 * GIB);
  f.world.available = 5 * GIB;
  await f.broker.evaluate();
  // Ollama is busy (a request just renewed its lease); the engine asks at the same priority.
  f.world.clock += 2_000;
  await f.broker.acquireForHost(ollamaRequest("orvlet-test-qwen30b"));
  let settled = false;
  const engine = f.broker.acquireForHost(engineRequest("interactive"));
  void engine.then(() => (settled = true));
  await waitFor(f, async () => /keeps the memory/u.test(await waiterReason(f)), "the anti-ping-pong wait");
  assert.equal(settled, false);
  assert.match(await waiterReason(f), /Ollama \(orvlet-test-qwen30b\) keeps the memory for \d+ s more/u);
  assert.deepEqual(f.world.ollamaUnloads, [], "the holder was not drained inside the window");
  // Once Ollama goes idle it hands over at once.
  f.world.clock += 20_000;
  assert.equal((await f.pump(engine)).outcome, "granted");
  assert.deepEqual(f.world.ollamaUnloads, [QWEN]);
});

test("3b: an engine still holding its model renews at once beside a busy holder; after its model unloads, the same request waits without ping-pong", async (t) => {
  // The live run's scenario 3 failed because the engine still held its lease from scenario 2: a
  // renewal of a resident lease is granted without a decision, so no anti-ping-pong wait appears.
  const f = await fixture(t);
  await enrollOllama(f);
  await f.broker.updateSettings({ headroomBytes: 8 * GIB, orvletEngineRank: 5, pingPongWindowMs: 120_000 });
  f.world.available = 40 * GIB;
  assert.equal((await f.pump(f.broker.acquireForHost(engineRequest("interactive")))).outcome, "granted");
  f.world.engineLoad(ENGINE_MODEL, 1 * GIB);
  await f.broker.evaluate();
  assert.equal((await f.pump(f.broker.acquireForHost(ollamaRequest("orvlet-test-qwen30b")))).outcome, "granted");
  f.world.ollamaLoad(QWEN, 20 * GIB);
  f.world.available = 5 * GIB;
  await f.broker.evaluate();
  f.world.clock += 2_000;
  await f.broker.acquireForHost(ollamaRequest("orvlet-test-qwen30b")); // Ollama busy again

  const renewed = await f.broker.acquireForHost(engineRequest("interactive"));
  assert.equal(renewed.outcome, "granted");
  assert.equal(renewed.waitedMs, 0, "a resident lease renews without a decision");
  assert.deepEqual(f.world.ollamaUnloads, [], "a renewal never drains anyone");

  // The engine's model unloads; once its own busy grace has passed the broker ends that lease.
  await f.world.supervisor().unload();
  f.world.clock += 11_000;
  await f.broker.acquireForHost(ollamaRequest("orvlet-test-qwen30b")); // Ollama stays busy meanwhile
  await waitFor(f, async () => !(await f.broker.status()).leases.some((lease) => lease.engineId === "orvlet-engine"), "the engine's lease to end");

  let settled = false;
  const engine = f.broker.acquireForHost(engineRequest("interactive"));
  void engine.then(() => (settled = true));
  await waitFor(f, async () => /keeps the memory/u.test(await waiterReason(f)), "the anti-ping-pong wait");
  assert.equal(settled, false);
  assert.deepEqual(f.world.ollamaUnloads, [], "the busy holder was not drained inside the window");
  f.world.clock += 20_000;
  assert.equal((await f.pump(engine)).outcome, "granted");
  assert.deepEqual(f.world.ollamaUnloads, [QWEN]);
});

test("4: a model loaded outside the broker is an unleased holder: reported, left running and counted against the grant", async (t) => {
  const f = await fixture(t);
  await enrollOllama(f);
  await f.broker.updateSettings({ headroomBytes: 8 * GIB });
  f.world.ollamaLoad(LLAMA, 2 * GIB);
  f.world.spawn(7000, 1, "/Applications/Big.app/Contents/MacOS/Big", 12 * GIB);
  f.world.available = 40 * GIB;
  const status = await f.broker.status();
  const holders = status.unleased.map((holder) => holder.name);
  assert.ok(holders.includes("llama-server"), `Ollama's runner is reported: ${holders.join(", ")}`);
  assert.ok(holders.includes("Big"), "a large same-user process is reported");
  const runner = status.unleased.find((holder) => holder.name === "llama-server")!;
  assert.deepEqual(runner.models, [LLAMA]);
  const granted = await f.pump(f.broker.acquireForHost(engineRequest()));
  assert.equal(granted.outcome, "granted");
  assert.equal(granted.contested, true, "a grant made while unleased holders exist is contested");
  assert.deepEqual(f.world.ollamaUnloads, [], "an unleased holder is never unloaded");
  assert.ok(f.world.rows.has(7000), "and never stopped");
  const grant = (await f.events()).findLast((event) => event.type === "grant")!;
  assert.ok(grant.unleasedBytes! >= 14 * GIB, "its memory is counted");
});

test("4b: a model loaded beside a leased one in the same engine is reported as unleased with the engine's claim", async (t) => {
  const f = await fixture(t);
  await ollamaHoldsQwen(f);
  f.world.ollamaLoad(LLAMA, 2 * GIB);
  const status = await f.broker.status();
  const extra = status.unleased.find((holder) => holder.models?.includes(LLAMA));
  assert.ok(extra, "the extra model is reported");
  assert.equal(extra.measurement, "engine-claim");
  assert.equal(extra.footprintBytes, 2 * GIB);
  assert.equal(status.leases.find((lease) => lease.model === "orvlet-test-qwen30b")?.state, "active", "the leased model keeps its lease");
});

test("5: a Hold blocks drains until it is released", async (t) => {
  const f = await fixture(t);
  await enrollOllama(f);
  await f.broker.updateSettings({ headroomBytes: 8 * GIB });
  f.world.available = 20 * GIB;
  await f.broker.hold({ label: "Video export", sizeBytes: 10 * GIB, timeoutMs: 600_000 });
  await waitFor(f, async () => (await f.broker.status()).leases.some((lease) => lease.priority === "hold"), "the Hold grant");
  let status = await f.broker.status();
  const hold = status.leases.find((lease) => lease.priority === "hold")!;
  assert.ok(hold, "the Hold is granted");
  f.world.available = 8 * GIB; // the export took its memory
  let settled = false;
  const engine = f.broker.acquireForHost(engineRequest());
  void engine.then(() => (settled = true));
  await waitFor(f, async () => /Hold/u.test(await waiterReason(f)), "the request to wait behind the Hold");
  assert.equal(settled, false);
  status = await f.broker.status();
  assert.match(status.waiters[0]!.reason, /held by the Hold "Video export"/u);
  await f.broker.release({ leaseId: hold.id });
  f.world.available = 18 * GIB;
  assert.equal((await f.pump(engine)).outcome, "granted");
});

test("6: after a Main restart the running holder re-attaches by PID plus start time without a double load", async (t) => {
  const f = await fixture(t);
  await ollamaHoldsQwen(f);
  const before = (await f.broker.status()).leases.find((lease) => lease.model === "orvlet-test-qwen30b")!;
  await f.restart();
  await f.broker.evaluate();
  const after = (await f.broker.status()).leases.find((lease) => lease.id === before.id)!;
  assert.equal(after.reattached, true);
  const result = await f.broker.acquireForHost(ollamaRequest("orvlet-test-qwen30b"));
  assert.equal(result.outcome, "granted");
  assert.equal(result.leaseId, before.id, "the same lease, renewed");
  assert.deepEqual(f.world.ollamaUnloads, [], "no unload and reload");
  assert.ok((await f.events()).some((event) => event.type === "reattach" && event.pid === before.process?.pid));
});

test("6b: a reused PID never inherits a lease; settle window blocks grants meanwhile", async (t) => {
  const f = await fixture(t);
  await ollamaHoldsQwen(f);
  await f.broker.dispose();
  // Ollama restarted with the same PID but a different start time while Orvlet was down.
  f.world.kill(100);
  f.world.spawn(100, 1, "/usr/local/bin/ollama", 20 * 1024 ** 2, 11500, "Tue Oct 20 09:30:00 2026");
  await f.restart();
  await f.broker.evaluate();
  const events = await f.events();
  assert.ok(events.some((event) => event.type === "reattach-expired" && /PID plus start time differ/u.test(event.reason ?? "")));
  assert.equal((await f.broker.status()).leases.length, 0);
});

test("7: the event log is gap-free across restarts, redacted, with measured footprints", async (t) => {
  const f = await fixture(t);
  await ollamaHoldsQwen(f);
  await f.pump(f.broker.acquireForHost(engineRequest()));
  await f.restart();
  await f.broker.evaluate();
  const events = await f.events();
  events.forEach((event, index) => assert.equal(event.seq, index + 1));
  for (const event of events.filter((entry) => entry.footprintBeforeBytes !== undefined || entry.footprintAfterBytes !== undefined)) {
    assert.equal(event.measurement, "phys_footprint");
  }
  assert.equal(JSON.stringify(events).includes("token"), false);
});

test("a release that never frees memory is stuck, keeps blocking with a reason, and frees late", async (t) => {
  const f = await fixture(t);
  await ollamaHoldsQwen(f);
  f.world.ollamaFrees = false;
  await f.broker.updateSettings({ releaseTimeoutMs: 5_000 });
  let settled = false;
  const engine = f.broker.acquireForHost(engineRequest());
  void engine.then(() => (settled = true));
  await waitFor(f, async () => /did not free its memory/u.test(await waiterReason(f)), "the stuck lease to block");
  const status = await f.broker.status();
  const stuck = status.leases.find((lease) => lease.state === "stuck")!;
  assert.ok(stuck, "the lease is stuck");
  assert.match(stuck.reason ?? "", /pid \d+ .* still holds 20\.0 GB/u);
  assert.equal(settled, false);
  assert.match(status.waiters[0]!.reason, /did not free its memory/u);
  assert.equal((await f.events()).some((event) => event.type === "signal"), false, "a process Orvlet did not start is never signalled");
  // The runner finally exits: the lease frees and the waiting request is served.
  const runner = f.world.ollamaLoaded.get(QWEN)!;
  f.world.available += f.world.rows.get(runner)!.bytes;
  f.world.kill(runner);
  f.world.ollamaLoaded.delete(QWEN);
  assert.equal((await f.pump(engine)).outcome, "granted");
});

test("only a process Orvlet started from the user's start command is signalled", async (t) => {
  const signals: string[] = [];
  const world = new World();
  const f = await fixture(t, world, {
    spawnEngine: () => ({ pid: 100, signal: (signal) => { signals.push(signal); world.ollamaFrees = true; const runner = world.ollamaLoaded.get(QWEN); if (runner) { world.available += world.rows.get(runner)!.bytes; world.kill(runner); world.ollamaLoaded.delete(QWEN); } return true; }, onExit: () => {} }),
  });
  const id = await enrollOllama(f);
  await f.broker.updateEnrollment({ id, startCommand: ["/usr/local/bin/ollama", "serve"] });
  await f.broker.startEngine({ id });
  await f.broker.updateSettings({ headroomBytes: 8 * GIB, releaseTimeoutMs: 2_000 });
  world.available = 30 * GIB;
  await f.pump(f.broker.acquireForHost(ollamaRequest("orvlet-test-qwen30b")));
  world.ollamaLoad(QWEN, 20 * GIB);
  world.available = 5 * GIB;
  await f.broker.evaluate();
  world.clock += 20_000;
  world.ollamaFrees = false;
  assert.equal((await f.pump(f.broker.acquireForHost(engineRequest()))).outcome, "granted");
  assert.deepEqual(signals, ["SIGTERM"]);
  const signalled = (await f.events()).filter((event) => event.type === "signal");
  assert.equal(signalled.length, 1);
  assert.equal(signalled[0]!.pid, 100);
});

test("a request that waits too long is refused with its reason", async (t) => {
  const world = new World();
  const directory = await mkdtemp(join(tmpdir(), "orvlet-memory-leases-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const broker = createMemoryLeaseBroker({
    store: createMemoryLeaseStore(directory), log: await createMemoryLeaseEventLog(directory), probe: world.probe(),
    orvletEngine: createOrvletEngineAdapter(world.supervisor()),
    adapterFor: (enrollment) => createEnrolledEngineAdapter(enrollment, { fetch: world.fetch, listeningPid: (port) => world.probe().listeningPid(port) }),
    autoTick: false, waitTimeoutMs: 50,
  });
  await broker.start();
  t.after(() => broker.dispose());
  await broker.enroll({ label: "Ollama", runtime: "ollama", baseUrl: OLLAMA_URL });
  await broker.hold({ label: "Game", sizeBytes: 1 * GIB, timeoutMs: 60_000 });
  await broker.evaluate();
  world.available = 1 * GIB;
  const result = await broker.acquireForHost(ollamaRequest("orvlet-test-llama1b", "batch"));
  assert.equal(result.outcome, "refused");
  assert.match(result.reason ?? "", /Hold "Game"/u);
});

test("policy: idle holders rank below every request; a busy higher holder is never drained by a lower one", () => {
  const base = { now: 100_000, availableBytes: 2 * GIB, headroomBytes: 1 * GIB, pingPongWindowMs: 15_000, unleasedBytes: 0, settling: false };
  const lease = { id: "a", engineId: "ext-1", engineLabel: "Ollama", model: "m", priority: "foreground" as const, sizeBytes: 10 * GIB, sizeSource: "measured" as const, state: "active" as const, grantedAt: 0, lastUsedAt: 0, pendingLoad: false, engineRank: 1 };
  const request = { engineId: "orvlet-engine", engineLabel: "Orvlet Engine", model: "x", priority: "batch" as const, sizeBytes: 4 * GIB, engineRank: 0, replacesOwnModel: true };
  assert.equal(decide({ ...base, leases: [{ ...lease, busy: false }], request }).kind, "drain");
  const blocked = decide({ ...base, leases: [{ ...lease, busy: true }], request });
  assert.equal(blocked.kind, "wait");
  assert.equal(decide({ ...base, leases: [], request: { ...request, priority: "foreground" } }).kind, "grant", "nothing to drain: foreground is granted over budget, contested");
  assert.equal(decide({ ...base, leases: [], request }).kind, "wait", "a lower request never triggers a load that does not fit");
});

test("probe parsers read top, ps and vm_stat output", () => {
  assert.equal(parseTopMemory("5149M"), 5149 * 1024 ** 2);
  assert.equal(parseTopMemory("24G+"), 24 * GIB);
  assert.equal(parseTopMemory("4688K"), 4688 * 1024);
  assert.equal(parseTopMemory("n/a"), undefined);
  const top = parseTopFootprints("Processes: 758 total\nPhysMem: 37G used\n\nPID    MEM   COMMAND         \n66527  5149M llama-server    \n84334  19M   ollama\n");
  assert.deepEqual(top.get(66527), { bytes: 5149 * 1024 ** 2, name: "llama-server" });
  const ps = parsePsTable("66527 84334   501 Tue Oct 20 08:47:43 2026     /Applications/Ollama.app/Contents/Resources/llama-server\n  884   1   501 Mon Oct  5 09:01:02 2026     /System/Library/X Y\n");
  assert.deepEqual(ps[0], { pid: 66527, ppid: 84334, uid: 501, startTime: "Tue Oct 20 08:47:43 2026", command: "/Applications/Ollama.app/Contents/Resources/llama-server" });
  assert.equal(ps[1]!.startTime, "Mon Oct 5 09:01:02 2026");
  assert.equal(ps[1]!.command, "/System/Library/X Y");
  const vm = parseVmStat("Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:     100.\nPages active:  5.\nPages inactive:   50.\nPages speculative:  10.\n", 1);
  assert.equal(vm.availableBytes, 160 * 16384);
});

test("contracts: loopback-only enrollment and the engine bridge's memoryLease operation", () => {
  assert.equal(normalizeMemoryLeaseBaseUrl("http://localhost:11434/"), "http://127.0.0.1:11434");
  assert.equal(normalizeMemoryLeaseBaseUrl("http://192.168.1.4:11434"), undefined);
  assert.equal(normalizeMemoryLeaseBaseUrl("http://user:pass@127.0.0.1:1"), undefined);
  assert.equal(memoryLeaseHostRequestSchema.safeParse({ engine: { kind: "orvlet-engine" }, model: "m", priority: "hold" }).success, false, "only the Hold command creates a hold");
  const base = { type: "orvlet-engine-request", requestId: "6f0b8f39-5d53-4f61-9f1e-3a3f4e7c2a10" };
  assert.equal(hostOrvletEngineRequestSchema.safeParse({ ...base, operation: "memoryLease", memoryLease: engineRequest() }).success, true);
  assert.equal(hostOrvletEngineRequestSchema.safeParse({ ...base, operation: "memoryLease" }).success, false);
  assert.equal(hostOrvletEngineRequestSchema.safeParse({ ...base, operation: "state", memoryLease: engineRequest() }).success, false);
  assert.equal(DEFAULT_MEMORY_LEASE_SETTINGS.pingPongWindowMs, 15_000);
});

test("Host provider path: the engine takes a foreground lease before its endpoint; a refusal stops the request; local endpoints ask, cloud ones do not", async () => {
  const calls: unknown[] = [];
  let answer: MemoryLeaseHostResult = { outcome: "granted", leaseId: "6f0b8f39-5d53-4f61-9f1e-3a3f4e7c2a10" };
  const providers: Record<string, unknown> = {
    engine: { templateId: "orvlet-engine", config: { access: {}, api: { type: "openai-chat-completions", baseUrl: "" } } },
    ollama: { config: { access: {}, api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:11434/v1" } } },
    cloud: { config: { access: {}, api: { type: "openai-chat-completions", baseUrl: "https://provider.example/v1" } } },
  };
  const resolve = createProviderRequestAuthResolver({
    start: async () => {},
    registry: { getProvider: (id: string) => providers[id], getModel: () => ({ config: { enabled: true } }) } as never,
    credentialStore: { load: async () => null },
    orvletEngine: {
      load: async () => ({ process: "running", generation: 1 }) as never,
      endpoint: async () => ({ baseUrl: "http://127.0.0.1:5555/v1", token: "t".repeat(64) }) as never,
      memoryLease: async (request) => (calls.push(request), answer),
    },
  });
  const request = (providerId: string) => ({
    requestId: "r", sessionId: "s", reason: "model-request" as const, workspace: { workspaceKey: "/qa", workspacePath: "/qa" },
    providerId, modelSelection: { providerId, modelId: "m1" },
  });
  assert.equal((await resolve(request("engine"))).headersApplied, true);
  assert.deepEqual(calls.pop(), { engine: { kind: "orvlet-engine" }, model: "m1", priority: "foreground" });
  // A keyless local server needs no credential: its lease is the only thing the Host adds.
  assert.deepEqual(await resolve(request("ollama")), { headersApplied: true, requestAuth: {} });
  assert.deepEqual(calls.pop(), { engine: { kind: "endpoint", baseUrl: "http://127.0.0.1:11434" }, model: "m1", priority: "interactive" });
  await resolve(request("cloud"));
  assert.equal(calls.length, 0, "a cloud provider never asks the broker");
  answer = { outcome: "refused", reason: "Memory is held by the Hold \"Game\"." };
  const refused = await resolve(request("engine"));
  assert.equal(refused.headersApplied, false);
  assert.match((refused as { errorMessage?: string }).errorMessage ?? "", /Hold "Game"/u);
});
