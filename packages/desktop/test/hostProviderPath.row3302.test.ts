// The Host service collection is installed after startup and detached during shutdown.
import assert from "node:assert/strict";
import type { FSWatcher } from "node:fs";
import test from "node:test";
import { ServiceCollection } from "@orvlet/services/collection";
import { IExternalAgentService } from "@orvlet/services/external-agents";
import { bootHostRuntimeScalingAdapter } from "../src/host/hostRuntimeScaling.js";

test("a Host PATH notification refreshes only the current local agent catalog", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1 });
  let collection: ServiceCollection | null = null;
  let path = "/initial";
  let changed!: () => void;
  let refreshes = 0;
  const adapter = bootHostRuntimeScalingAdapter({
    getLocalServices: () => collection,
    controllerOptions: {
      initialPath: path,
      evictionSweepIntervalMs: 0,
      pathWatcher: {
        readHostPath: () => path,
        debounceMs: 10,
        watchDir(_dir, listener) {
          changed = () => listener("rename", "fixture");
          return { close() {} } as FSWatcher;
        },
      },
    },
  });
  t.after(() => adapter.dispose());
  changed();
  t.mock.timers.tick(10);
  await Promise.resolve();
  assert.equal(refreshes, 0);
  collection = new ServiceCollection().register(IExternalAgentService, {
    refreshMissingAgentCommands: async () => { refreshes++; },
  } as IExternalAgentService);
  changed();
  changed();
  t.mock.timers.tick(10);
  await Promise.resolve();
  assert.equal(refreshes, 1);
  path = "/replacement";
  t.mock.timers.tick(5_000);
  t.mock.timers.tick(10);
  await Promise.resolve();
  assert.deepEqual(adapter.watchedPathDirectories, [path]);
  assert.equal(refreshes, 2);
  collection = null;
  changed();
  t.mock.timers.tick(10);
  await Promise.resolve();
  assert.equal(refreshes, 2);
  adapter.dispose();
  assert.deepEqual(adapter.watchedPathDirectories, []);
});
