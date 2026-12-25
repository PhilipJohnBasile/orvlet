// Main controller protocol for demonstration input; the fake helper observes no desktop events.
// Run: pnpm exec tsx --test tests/demonstration-input-controller.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { createComputerUseController } from "../packages/desktop/src/main/computerUse/computerUseController.ts";
import type { ComputerUseHelperClient } from "../packages/desktop/src/main/computerUse/computerUseHelperClient.ts";

test("demonstration input RPCs use Main's screenshot-only helper and validate acknowledgements", async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const helper: ComputerUseHelperClient = {
    async request(method, params) {
      calls.push({ method, params });
      switch (method) {
        case "startDemonstrationInputCapture":
          return { started: true };
        case "drainDemonstrationInputCapture":
          return { events: [{ kind: "text-entry" }], dropped: 0 };
        case "stopDemonstrationInputCapture":
          return { events: [], dropped: 0 };
        case "discardDemonstrationInputCapture":
          return { discarded: true };
        default:
          return {};
      }
    },
    async terminate() {},
    isRunning: () => true,
  };
  const controller = createComputerUseController({
    platform: "darwin",
    darwinMajorVersion: 27,
    helperPath: "/fake",
    createHelper: () => helper,
    createPreviewHelper: () => helper,
    hostProcessIds: [101, 102],
    hostBundleIds: ["com.example.orvlet"],
    indicator: { show: () => {}, hide: () => {} },
    onStatusChanged: () => {},
    logger: { info: () => {}, warn: () => {} },
  });

  await controller.startDemonstrationInputCapture();
  assert.deepEqual(await controller.drainDemonstrationInputCapture(), { events: [{ kind: "text-entry" }], dropped: 0 });
  assert.deepEqual(await controller.stopDemonstrationInputCapture(), { events: [], dropped: 0 });
  await controller.discardDemonstrationInputCapture();
  assert.deepEqual(calls.map(({ method }) => method), [
    "startDemonstrationInputCapture",
    "drainDemonstrationInputCapture",
    "stopDemonstrationInputCapture",
    "discardDemonstrationInputCapture",
  ]);
  assert.deepEqual(calls[0]!.params, {
    hostBundleIds: ["com.example.orvlet"],
    hostProcessIds: [101, 102],
  });
  await controller.dispose();
});

test("demonstration input cannot start when the Computer Use helper is unavailable", async () => {
  let spawned = 0;
  const controller = createComputerUseController({
    platform: "linux",
    darwinMajorVersion: 0,
    helperPath: null,
    createHelper: () => {
      spawned += 1;
      throw new Error("must not start");
    },
    hostProcessIds: [],
    hostBundleIds: [],
    indicator: { show: () => {}, hide: () => {} },
    onStatusChanged: () => {},
    logger: { info: () => {}, warn: () => {} },
  });
  await assert.rejects(controller.startDemonstrationInputCapture(), (error: { code?: string }) => error.code === "helper_unavailable");
  assert.equal(spawned, 0);
  await controller.dispose();
});
