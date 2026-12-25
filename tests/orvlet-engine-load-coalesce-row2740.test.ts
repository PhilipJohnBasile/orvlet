// Row 2740 (specs/orvlet-engine-load-progress.md): concurrent loads of the same model with the same options share one load request.
import assert from "node:assert/strict";
import test from "node:test";
import { createOrvletEngineSupervisor } from "../packages/desktop/src/main/orvletEngine.ts";
import type { OrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";

function fakeProcess() {
  const loads: unknown[] = [];
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const process: OrvletEngineProcess = {
    pid: 1, port: 50_004, version: "0.1.0", capabilities: [],
    async request(method, params) {
      if (method === "load") { loads.push(params); await gate; return { loaded: true }; }
      return undefined;
    },
    onStatus: () => () => {}, onDownloads: () => () => {}, onActivity: () => () => {}, onExit: () => () => {},
    async stop() {},
  };
  return { process, loads, release: () => release() };
}

test("two concurrent loads of one model make one engine load; a different model or a later load loads again", async () => {
  const fake = fakeProcess();
  const supervisor = createOrvletEngineSupervisor({
    executablePath: process.execPath, env: {}, logger: { info() {}, warn() {} },
    engineOptions: () => ({ idleUnloadSeconds: 900, promptReuse: true }),
    startProcess: async () => fake.process,
  });
  const first = supervisor.load("m/a");
  const second = supervisor.load("m/a");
  const other = supervisor.load("m/b");
  const sameModelOtherContext = supervisor.load("m/a", 4096);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(fake.loads.length, 3, "m/a (shared), m/b and m/a with another context are three distinct loads");
  fake.release();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a, b, "both callers get the one load's state");
  await Promise.all([other, sameModelOtherContext]);
  await supervisor.load("m/a");
  assert.equal(fake.loads.length, 4, "a load after the first finished is a new load");
});
