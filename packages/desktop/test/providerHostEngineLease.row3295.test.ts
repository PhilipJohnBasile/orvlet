// Row 3295: an engine Main starts directly is leased for next-launch recovery and released on exit; a kept engine is not leased.
import assert from "node:assert/strict";
import test from "node:test";
import type { BackendRecoveryLease } from "../src/main/processRecovery/index.js";
import { installKeptEngineSupport } from "../src/main/providerHost/providerHostMain.js";

const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;

function harness(enabled: boolean) {
  const tracked: Array<{ pid: number; expectedExecutable: string | null | undefined }> = [];
  const released: Array<string | undefined> = [];
  const exitListeners: Array<(exit: { expected: boolean }) => void> = [];
  const lease: BackendRecoveryLease = {
    directory: "/unused",
    async track(pid, options) { tracked.push({ pid, expectedExecutable: options?.expectedExecutable }); return `record-${pid}`; },
    async release(record) { released.push(record); },
    async recover() { return 0; },
  };
  const support = installKeptEngineSupport({
    settingsFile: "/tmp/orvlet-row3295/app/settings.json",
    readSettings: async () => ({ keepRunning: enabled }) as never,
    logger,
    stopCurrentEngine: async () => undefined,
    ipc: { handle() {} },
    recoveryLease: lease,
    startEngine: (async () => ({ pid: 4242, onExit: (listener: (exit: { expected: boolean }) => void) => { exitListeners.push(listener); return () => undefined; } })) as never,
  });
  return { support, tracked, released, exitListeners };
}

test("a directly started engine is leased with its executable and released when it exits", async () => {
  const { support, tracked, released, exitListeners } = harness(false);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const engine = await support.startProcess({ executablePath: "/engine/bin", token: "t", engineOptions: {} as never, logger } as never);
  assert.equal(engine.pid, 4242);
  assert.deepEqual(tracked, [{ pid: 4242, expectedExecutable: "/engine/bin" }]);
  assert.equal(exitListeners.length, 1);
  exitListeners[0]!({ expected: true });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(released, ["record-4242"]);
});
