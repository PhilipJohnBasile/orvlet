// Row 2469: a model load that never finishes is stopped instead of waited on (specs/orvlet-engine-load-progress.md).
import assert from "node:assert/strict";
import test from "node:test";
import { createOrvletEngineSupervisor } from "../packages/desktop/src/main/orvletEngine.ts";
import type { OrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";

function stuckProcess(cancelWorks: boolean) {
  const calls: string[] = [];
  let stopped = 0;
  const process: OrvletEngineProcess = {
    pid: 1,
    port: 50_003,
    version: "0.1.0",
    capabilities: [],
    async request(method) {
      calls.push(method);
      if (method === "load") throw new Error("The Orvlet Engine did not answer load in time.");
      if (method === "cancelLoad") {
        if (cancelWorks) return undefined;
        throw new Error("The Orvlet Engine did not answer cancelLoad in time.");
      }
      return undefined;
    },
    onStatus: () => () => {},
    onDownloads: () => () => {},
    onActivity: () => () => {},
    onExit: () => () => {},
    async stop() {
      stopped += 1;
    },
  };
  return { process, calls, stopped: () => stopped };
}

for (const cancelWorks of [true, false]) {
  test(`a stuck load is ${cancelWorks ? "cancelled" : "stopped by stopping the engine"} and reported clearly`, async () => {
    const fake = stuckProcess(cancelWorks);
    const supervisor = createOrvletEngineSupervisor({
      executablePath: process.execPath,
      env: {},
      logger: { info() {}, warn() {} },
      engineOptions: () => ({ idleUnloadSeconds: 900, promptReuse: true }),
      loadTimeoutMs: 60_000,
      startProcess: async () => fake.process,
    });
    await assert.rejects(supervisor.load("mlx-community/Stuck-4bit"), /took longer than 1 minutes? and was stopped/u);
    assert.ok(fake.calls.includes("cancelLoad"));
    assert.equal(fake.stopped(), cancelWorks ? 0 : 1);
  });
}
