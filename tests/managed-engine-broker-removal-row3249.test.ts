// Compose the production manager, broker and production admission wiring. No process is launched.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test, { type TestContext } from "node:test";
import { MANAGED_ENGINE_RECIPES, type ManagedEngineRecord } from "../packages/shared/src/managed-engine-installs.ts";
import { DEFAULT_MEMORY_LEASE_SETTINGS } from "../packages/shared/src/memory-lease-broker.ts";
import { createManagedEngineManager } from "../packages/desktop/src/main/managedEngines/managedEngineManager.ts";
import { managedEngineBrokerLaunchOptions } from "../packages/desktop/src/main/managedEngines/managedEngineLaunchAdmission.ts";
import { createMemoryLeaseBroker } from "../packages/desktop/src/main/memoryLease/memoryLeaseBroker.ts";
import { createMemoryLeaseStore, createMemoryLeaseEventLog } from "../packages/desktop/src/main/memoryLease/memoryLeaseStore.ts";
import type { ProbeProcessRow } from "../packages/desktop/src/main/memoryLease/memoryLeaseProbe.ts";

const recipe = MANAGED_ENGINE_RECIPES[0]!;
const request = { engine: recipe.engine };
const enrollmentId = "ext-123456789abc";
const enrolled = { id: enrollmentId };
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
async function fixture(t: TestContext, pending = false, external = false, projection: Pick<Parameters<typeof createMemoryLeaseBroker>[0], "onStatus" | "startCommandUnavailableReason"> = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-broker-removal-")));
  const engineRoot = join(root, "engines");
  const revision = recipe.revisions.at(-1)!;
  const installPath = join(engineRoot, recipe.engine, revision.commit);
  const executablePath = join(installPath, "bin", "llama-server");
  await mkdir(join(installPath, "bin"), { recursive: true });
  await writeFile(executablePath, "fixture bytes");
  await writeFile(join(installPath, "LICENSE"), "fixture license");
  const record: ManagedEngineRecord = { version: 1, engine: recipe.engine, ...(pending ? { removalPending: true as const } : {}), current: { revision: revision.commit, tag: revision.tag, recipeVersion: recipe.recipeVersion, installPath, executablePath, executableSha256: createHash("sha256").update("fixture bytes").digest("hex"), sourceUrl: recipe.sourceUrl, builtAt: new Date(0).toISOString(), buildDevices: ["Metal"] }, updatedAt: new Date(0).toISOString() };
  const recordPath = join(engineRoot, recipe.engine, "install.json");
  await writeFile(recordPath, JSON.stringify(record));
  const argv = [external ? "/external/user/llama-server" : executablePath, "-m", join(root, "keep.gguf")];
  await writeFile(argv[2]!, "preserve model");
  const store = createMemoryLeaseStore(join(root, "memory-leases"));
  await store.save({ settings: { ...DEFAULT_MEMORY_LEASE_SETTINGS }, enrollments: [{ id: enrollmentId, label: "retained managed build", runtime: "llama.cpp", baseUrl: "http://127.0.0.1:8080", unloadMethod: "none", rank: 2, enrolledAt: 1, startCommand: argv }], leases: [] });
  const rows = new Map<number, ProbeProcessRow>();
  const children: { pid: number; exit(): void }[] = [];
  let sampleGate: ReturnType<typeof deferred> | undefined;
  let failSample = false;
  let spawnError = false;
  const spawned = deferred();
  const manager = createManagedEngineManager({ root: engineRoot, logger: { info() {}, warn() {} }, portAnswers: async () => false });
  await manager.start();
  const broker = createMemoryLeaseBroker({
    store, log: await createMemoryLeaseEventLog(join(root, "events")), autoTick: false,
    ...managedEngineBrokerLaunchOptions(manager, () => {
      if (spawnError) throw new Error("scripted spawn failure");
      const pid = 7000 + children.length;
      const listeners: (() => void)[] = [];
      let exited = false;
      const child = {
        pid,
        signal: () => false,
        onExit(listener: () => void) { if (exited) queueMicrotask(listener); else listeners.push(listener); },
        exit() { exited = true; rows.delete(pid); for (const listener of listeners) listener(); },
      };
      rows.set(pid, { pid, ppid: 1, uid: 501, startTime: `fixture-${pid}`, command: executablePath });
      children.push(child);
      spawned.resolve();
      return child;
    }),
    ...projection,
    probe: {
      uid: 501,
      processTable: async () => { if (sampleGate) await sampleGate.promise; if (failSample) throw new Error("scripted sampling failure"); return [...rows.values()]; },
      footprints: async () => new Map(), systemMemory: async () => ({ availableBytes: 64 * 1024 ** 3, totalBytes: 128 * 1024 ** 3 }), listeningPid: async () => undefined,
    },
    adapterFor: (entry) => ({ id: entry.id, boundary: "idle-signal", unloadMethod: "none", resident: async () => undefined, busy: async () => false, estimate: async () => undefined, unload: async () => {}, rootPid: async () => undefined, sameModel: (a, b) => a === b }),
  });
  await broker.start();
  t.after(async () => { for (const child of children) child.exit(); await broker.dispose(); await manager.dispose(); await rm(root, { recursive: true, force: true }); });
  return { manager, broker, children, spawned, argv, record, recordPath, executablePath, store,
    blockSample() { sampleGate = deferred(); return sampleGate; },
    setFailSample(value: boolean) { failSample = value; },
    setSpawnError(value: boolean) { spawnError = value; },
  };
}

test("pre-port-bind broker child reserves managed build even while process identity sampling is blocked", async (t) => {
  const f = await fixture(t);
  const gate = f.blockSample();
  const start = f.broker.startEngine(enrolled);
  await f.spawned.promise;
  assert.equal((await f.manager.status()).engines[0]!.enrolledLaunchActive, true);
  await assert.rejects(f.manager.remove(request), /starting or running/u);
  await assert.rejects(f.manager.install({ ...request, revision: recipe.revisions[0]!.commit }), /starting or running/u);
  await assert.rejects(f.manager.rollback(request), /starting or running/u);
  assert.equal(await readFile(f.executablePath, "utf8"), "fixture bytes");
  gate.resolve();
  await start;
  f.children[0]!.exit();
  await f.manager.remove(request);
});

test("running broker launch blocks removal until observed exit; stale callbacks cannot release a newer launch", async (t) => {
  const f = await fixture(t);
  await f.broker.startEngine(enrolled);
  await assert.rejects(f.manager.remove(request), /starting or running/u);
  f.children[0]!.exit();
  await f.broker.startEngine(enrolled);
  f.children[0]!.exit();
  await assert.rejects(f.manager.remove(request), /starting or running/u);
  f.children[1]!.exit();
  await f.manager.remove(request);
});

test("removal reservation wins before broker spawn, and a removed saved command cannot be launched", async (t) => {
  const f = await fixture(t);
  const removal = f.manager.remove(request);
  await assert.rejects(f.broker.startEngine(enrolled), /being changed|removed|unavailable/u);
  await removal;
  await assert.rejects(f.broker.startEngine(enrolled), /removed|unavailable/u);
  assert.equal(f.children.length, 0);
  const status = await f.broker.status();
  assert.equal(status.engines[0]!.hasStartCommand, false);
  assert.match(status.engines[0]!.startCommandUnavailableReason!, /removed/u);
  assert.deepEqual((await f.store.load()).enrollments[0]!.startCommand, f.argv);
  assert.equal(await readFile(f.argv[2]!, "utf8"), "preserve model");
});

test("restart with persisted pending removal and retained enrollment exposes no usable command and spawns nothing", async (t) => {
  const f = await fixture(t, true);
  await assert.rejects(f.broker.startEngine(enrolled), /removal is incomplete/u);
  assert.equal(f.children.length, 0);
  const status = await f.broker.status();
  assert.equal(status.engines[0]!.hasStartCommand, false);
  assert.match(status.engines[0]!.startCommandUnavailableReason!, /removal is incomplete/u);
  assert.deepEqual((await f.store.load()).enrollments[0]!.startCommand, f.argv);
});

test("sampling failure and unenrollment cannot release admission for a child that is still alive", async (t) => {
  const f = await fixture(t);
  f.setFailSample(true);
  await assert.rejects(f.broker.startEngine(enrolled), /sampling failure/u);
  await assert.rejects(f.manager.remove(request), /starting or running/u);
  f.setFailSample(false);
  await f.broker.unenroll(enrolled);
  await f.broker.dispose();
  await assert.rejects(f.manager.remove(request), /starting or running/u);
  f.children[0]!.exit();
  await f.manager.remove(request);
});

test("failed spawn releases admission and external enrollment remains independent", async (t) => {
  const f = await fixture(t);
  f.setSpawnError(true);
  await assert.rejects(f.broker.startEngine(enrolled), /spawn failure/u);
  await f.manager.remove(request);
  const external = await fixture(t, false, true);
  await external.broker.startEngine(enrolled);
  await external.manager.remove(request);
  assert.equal(external.children.length, 1);
});


test("superseded availability publication cannot restore Start after manager invalidation", async (t) => {
  const oldLookup = deferred();
  const entered = deferred();
  const updated = deferred();
  let first = true;
  let removed = false;
  const starts: boolean[] = [];
  const f = await fixture(t, false, false, {
    startCommandUnavailableReason: async () => {
      const captured = removed ? "The managed build was removed." : undefined;
      if (first) { first = false; entered.resolve(); await oldLookup.promise; }
      return captured;
    },
    onStatus: (status) => {
      const row = status.engines.find((entry) => entry.id === enrollmentId);
      if (row) { starts.push(row.hasStartCommand); if (!row.hasStartCommand) updated.resolve(); }
    },
  });
  t.after(() => oldLookup.resolve());
  await entered.promise;
  removed = true;
  f.broker.refreshStartCommands();
  await updated.promise;
  oldLookup.resolve();
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(starts.at(-1), false);
  assert.equal(starts.includes(true), false);
});
