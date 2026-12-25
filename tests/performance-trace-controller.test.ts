import assert from "node:assert/strict";
import { test } from "node:test";
import {
  performanceTraceActionSchema,
  performanceTraceStateSchema,
  type PerformanceTraceState,
} from "../packages/shared/src/performance-trace.js";
import {
  PerformanceTraceController,
  type PerformanceTracePorts,
} from "../packages/desktop/src/main/performanceTraceController.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function fixture(overrides: Partial<PerformanceTracePorts> = {}) {
  const events: PerformanceTraceState[] = [];
  const calls: string[] = [];
  const ports: PerformanceTracePorts = {
    recoveryDirectory: "/local/traces",
    allocateTracePath: async () => "/local/traces/recovery.json",
    startRecording: async () => {
      calls.push("start");
    },
    stopRecording: async () => {
      calls.push("stop");
    },
    fileSize: async () => 1024,
    selectSavePath: async () => "/chosen/trace.json",
    copyTrace: async (source, destination) => {
      calls.push(`copy:${source}:${destination}`);
    },
    now: () => 100,
    changed: (state) => events.push(state),
    warn: (message) => calls.push(message),
    ...overrides,
  };
  return { controller: new PerformanceTraceController(ports), events, calls, ports };
}

test("start, stop and save preserve a local recovery trace with monotonic snapshots", async () => {
  const { controller, events, calls } = fixture();
  assert.equal(controller.snapshot().phase, "idle");
  assert.equal((await controller.control("start")).phase, "recording");
  assert.equal((await controller.control("stop")).phase, "ready");
  const result = await controller.control("save");
  assert.equal(result.phase, "idle");
  assert.equal(result.savedPath, "/chosen/trace.json");
  assert.equal(result.tracePath, "/local/traces/recovery.json");
  assert.equal(result.sizeBytes, 1024);
  assert.deepEqual(calls, ["start", "stop", "copy:/local/traces/recovery.json:/chosen/trace.json"]);
  assert.deepEqual(
    events.map((event) => event.phase),
    ["starting", "recording", "stopping", "ready", "saving", "idle"],
  );
  assert.deepEqual(
    events.map((event) => event.revision),
    [1, 2, 3, 4, 5, 6],
  );
  for (const event of events)
    assert.equal(performanceTraceStateSchema.safeParse(event).success, true);
});

test("duplicate starts reject without a second native recording; overlapping stops join", async () => {
  const start = deferred<void>();
  const stop = deferred<void>();
  let starts = 0;
  let stops = 0;
  const { controller } = fixture({
    startRecording: () => {
      starts++;
      return start.promise;
    },
    stopRecording: () => {
      stops++;
      return stop.promise;
    },
  });
  const starting = controller.control("start");
  await assert.rejects(controller.control("start"), /already active/);
  start.resolve();
  await starting;
  await assert.rejects(controller.control("start"), /already active/);
  const first = controller.control("stop");
  const second = controller.control("stop");
  stop.resolve();
  assert.deepEqual(await first, await second);
  assert.equal(starts, 1);
  assert.equal(stops, 1);
});

test("save cancellation and copy failure keep the same trace available for retry", async () => {
  const { controller, ports } = fixture();
  await controller.control("start");
  await controller.control("stop");
  ports.selectSavePath = async () => null;
  const canceled = await controller.control("save");
  assert.equal(canceled.phase, "ready");
  assert.equal(canceled.error, undefined);
  ports.selectSavePath = async () => "/chosen/retry.json";
  ports.copyTrace = async () => {
    throw new Error("disk full");
  };
  assert.match((await controller.control("save")).error!, /kept locally.*disk full/);
  assert.equal(controller.snapshot().phase, "ready");
  ports.copyTrace = async () => {};
  assert.equal((await controller.control("save")).savedPath, "/chosen/retry.json");
});

test("overlapping save commands share one dialog and a dialog failure remains recoverable", async () => {
  const selected = deferred<string | null>();
  let dialogs = 0;
  const { controller, ports } = fixture({
    selectSavePath: () => {
      dialogs++;
      return selected.promise;
    },
  });
  await controller.control("start");
  await controller.control("stop");
  const first = controller.control("save");
  const second = controller.control("save");
  selected.reject(new Error("dialog closed unexpectedly"));
  assert.deepEqual(await first, await second);
  assert.equal(dialogs, 1);
  assert.equal(controller.snapshot().phase, "ready");
  ports.selectSavePath = async () => "/chosen/trace.json";
  assert.equal((await controller.control("save")).phase, "idle");
});

test("native stop failure reports unknown recording state and permits only retry stop", async () => {
  const { controller, ports } = fixture({
    stopRecording: async () => {
      throw new Error("flush failed");
    },
  });
  await controller.control("start");
  const failed = await controller.control("stop");
  assert.equal(failed.phase, "stop-failed");
  assert.match(failed.error!, /state is unknown/);
  await assert.rejects(controller.control("start"), /already active/);
  await assert.rejects(controller.control("save"), /Stop the performance trace/);
  ports.stopRecording = async () => {};
  assert.equal((await controller.control("stop")).phase, "ready");
});

test("an unreadable or empty finalized file reports stopped state and allows a new recording", async () => {
  for (const fileSize of [
    async () => 0,
    async () => {
      throw new Error("missing file");
    },
  ]) {
    const { controller } = fixture({ fileSize });
    await controller.control("start");
    const failed = await controller.control("stop");
    assert.equal(failed.phase, "file-failed");
    assert.match(failed.error!, /Recording stopped/);
    assert.equal((await controller.control("start")).phase, "recording");
  }
});

test("a failed start returns idle and can be retried", async () => {
  const { controller, ports } = fixture({
    startRecording: async () => {
      throw new Error("unavailable");
    },
  });
  assert.equal((await controller.control("start")).phase, "idle");
  ports.startRecording = async () => {};
  assert.equal((await controller.control("start")).phase, "recording");
});

test("a failed renderer notification does not change the native recording state", async () => {
  const { controller } = fixture({
    changed: () => {
      throw new Error("window closed");
    },
  });
  assert.equal((await controller.control("start")).phase, "recording");
  assert.equal(controller.snapshot().phase, "recording");
  assert.equal((await controller.control("stop")).phase, "ready");
});

test("shutdown waits for startup and finalizes once without a save dialog", async () => {
  const start = deferred<void>();
  const { controller, calls } = fixture({
    startRecording: () => start.promise,
    selectSavePath: async () => {
      throw new Error("shutdown must not ask to save");
    },
  });
  const starting = controller.control("start");
  const shutdown = controller.shutdown();
  await assert.rejects(controller.control("start"), /Orvlet is closing/);
  start.resolve();
  await starting;
  await shutdown;
  assert.equal(controller.snapshot().phase, "ready");
  assert.deepEqual(calls, ["stop"]);
});

test("shutdown does not wait for a save dialog because the finalized recovery file is preserved", async () => {
  const selected = deferred<string | null>();
  const { controller } = fixture({ selectSavePath: () => selected.promise });
  await controller.control("start");
  await controller.control("stop");
  const saving = controller.control("save");
  await controller.shutdown();
  assert.equal(controller.snapshot().tracePath, "/local/traces/recovery.json");
  selected.resolve(null);
  await saving;
});

test("the IPC command contract rejects unknown actions and structured path payloads", () => {
  assert.equal(performanceTraceActionSchema.safeParse("start").success, true);
  assert.equal(performanceTraceActionSchema.safeParse("upload").success, false);
  assert.equal(
    performanceTraceActionSchema.safeParse({ action: "save", path: "/private/file" }).success,
    false,
  );
});

test("shutdown's deadline preserves uncertain state without claiming a hung start completed", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const start = deferred<void>();
  const { controller, calls } = fixture({ startRecording: () => start.promise });
  const starting = controller.control("start");
  const stopping = controller.shutdown();
  context.mock.timers.tick(5_000);
  await stopping;
  assert.equal(controller.snapshot().phase, "starting");
  assert.match(calls[0]!, /exceeded five seconds/);
  start.resolve();
  await starting;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(controller.snapshot().phase, "ready");
});
