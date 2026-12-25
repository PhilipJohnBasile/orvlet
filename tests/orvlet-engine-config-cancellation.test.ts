import assert from "node:assert/strict";
import test from "node:test";
import {
  buildOrvletEngineOptions,
  createOrvletEngineSupervisor,
} from "../packages/desktop/src/main/orvletEngine.ts";
import type {
  OrvletEngineExit,
  OrvletEngineProcess,
} from "../packages/desktop/src/main/orvletEngineProcess.ts";
import {
  orvletEngineStatusSchema,
  type OrvletEngineOptions,
  type OrvletEngineStatus,
} from "../packages/shared/src/orvlet-engine.ts";

const appleSilicon = process.platform === "darwin" && process.arch === "arm64";

function engineStatus(): OrvletEngineStatus {
  return orvletEngineStatusSchema.parse({
    state: "ready",
    model: {
      id: "m",
      name: "m",
      format: "mlx",
      contextTokens: 4096,
      weightsBytes: 1,
      loadedAt: 1,
      loadSeconds: 1,
      supportsTools: true,
      kvBits: 8,
    },
    memory: {
      budgetBytes: 1,
      availableBytes: 1,
      reservedBytes: 0,
      mlxActiveBytes: 0,
      mlxCacheBytes: 0,
      mlxPeakBytes: 0,
      physicalBytes: 1,
    },
    conditions: { memoryPressure: 0, thermalState: 0, lowPowerMode: false },
    requestsServed: 0,
    requestsWaiting: 0,
    promptReuse: true,
    retainedPromptTokens: 0,
    lastReusedPromptTokens: 0,
    idleUnloadSeconds: 900,
  });
}

function optionsFor(folder: string): OrvletEngineOptions {
  return buildOrvletEngineOptions(
    { orvletModelLibraryFolders: [{ id: folder, path: `/${folder}` }] },
    "/data",
    "/home",
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() >= deadline)
      throw new Error("Timed out waiting for the fake Engine protocol event.");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

function outcome(configureRequestId: string, state: "completed" | "cancelled" | "unknown") {
  if (state === "completed") {
    return { configureRequestId, state, mutationApplied: true, status: engineStatus() } as const;
  }
  if (state === "cancelled") return { configureRequestId, state, mutationApplied: false } as const;
  return {
    configureRequestId,
    state,
    mutationApplied: null,
    error: "The fake registry lost the apply state.",
  } as const;
}

function fakeProcess(requestTracked: OrvletEngineProcess["requestTracked"]) {
  const exits = new Set<(exit: OrvletEngineExit) => void>();
  const requests: Array<{ method: string; params?: Record<string, unknown> }> = [];
  let stopped = false;
  const process: OrvletEngineProcess = {
    pid: 4242,
    port: 50_001,
    version: "0.1.0",
    capabilities: [],
    async request(method, params) {
      requests.push({ method, params });
      if (stopped) throw new Error("The Orvlet Engine stopped before it answered.");
      if (method === "status") return engineStatus();
      if (method === "ackConfigureOutcome") return { acknowledged: true };
      return {};
    },
    requestTracked,
    onStatus: () => () => {},
    onDownloads: () => () => {},
    onExit(listener) {
      exits.add(listener);
      return () => exits.delete(listener);
    },
    async stop() {
      stopped = true;
    },
  };
  return {
    process,
    requests,
    exit(exit: OrvletEngineExit = { code: 1, signal: null, expected: false }) {
      stopped = true;
      for (const listener of exits) listener(exit);
    },
  };
}

test(
  "a long generation cancels only the stale snapshot and holds later settings behind latest re-admission",
  { skip: !appleSilicon, timeout: 10_000 },
  async () => {
    let selectedFolder = "old";
    let nextId = 0;
    const tracked: Array<{
      id: string;
      method: string;
      params?: Record<string, unknown>;
      response: ReturnType<typeof deferred<unknown>>;
    }> = [];
    const fake = fakeProcess((method, params) => {
      const id = String(++nextId);
      const response = deferred<unknown>();
      tracked.push({ id, method, params, response });
      if (method === "cancelConfigure") {
        const originalId = String(params?.configureRequestId);
        const original = tracked.find((request) => request.id === originalId)!;
        const cancelled = outcome(originalId, "cancelled");
        original.response.resolve(cancelled);
        response.resolve(cancelled);
      } else if (
        method === "configure" &&
        tracked.filter((request) => request.method === "configure").length === 3
      ) {
        response.resolve(outcome(id, "completed"));
      }
      return { id, response: response.promise };
    });
    const supervisor = createOrvletEngineSupervisor({
      executablePath: process.execPath,
      env: {},
      logger: { info() {}, warn() {} },
      configurePendingNoticeMs: 15,
      engineOptions: () => optionsFor(selectedFolder),
      startProcess: async () => fake.process,
    });

    try {
      await supervisor.start();
      const firstReconfigure = supervisor.reconfigure();
      await waitFor(() => tracked.some((request) => request.method === "configure"));
      selectedFolder = "latest";
      const queuedReconfigure = supervisor.reconfigure();
      await waitFor(() => tracked.some((request) => request.method === "cancelConfigure"));
      await waitFor(() => tracked.filter((request) => request.method === "configure").length === 2);

      const configureRequests = () => tracked.filter((request) => request.method === "configure");
      const snapshotFolders = (request: (typeof tracked)[number]) => {
        const options = request.params?.options;
        assert.ok(options);
        return (options as OrvletEngineOptions).libraryFolders;
      };
      assert.deepEqual(snapshotFolders(configureRequests()[0]!), [{ id: "old", path: "/old" }]);
      assert.deepEqual(snapshotFolders(configureRequests()[1]!), [
        { id: "latest", path: "/latest" },
      ]);

      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(
        configureRequests().length,
        2,
        "the next settings update must wait for re-admission to finish",
      );
      configureRequests()[1]!.response.resolve(outcome(configureRequests()[1]!.id, "completed"));
      await Promise.all([firstReconfigure, queuedReconfigure]);

      assert.deepEqual(
        configureRequests().map(snapshotFolders),
        [
          [{ id: "old", path: "/old" }],
          [{ id: "latest", path: "/latest" }],
          [{ id: "latest", path: "/latest" }],
        ],
        "the cancelled stale snapshot is replaced with the latest persisted settings",
      );
      assert.equal(
        fake.requests.filter((request) => request.method === "ackConfigureOutcome").length,
        3,
      );
    } finally {
      await supervisor.dispose();
    }
  },
);

test(
  "a configure that crossed its mutation fence returns one shared terminal result to both requests",
  { skip: !appleSilicon, timeout: 10_000 },
  async () => {
    let nextId = 0;
    const tracked: Array<{
      id: string;
      method: string;
      params?: Record<string, unknown>;
      response: ReturnType<typeof deferred<unknown>>;
    }> = [];
    const fake = fakeProcess((method, params) => {
      const id = String(++nextId);
      const response = deferred<unknown>();
      tracked.push({ id, method, params, response });
      if (method === "cancelConfigure") {
        const originalId = String(params?.configureRequestId);
        const completed = outcome(originalId, "completed");
        tracked.find((request) => request.id === originalId)!.response.resolve(completed);
        response.resolve(completed);
      }
      return { id, response: response.promise };
    });
    const supervisor = createOrvletEngineSupervisor({
      executablePath: process.execPath,
      env: {},
      logger: { info() {}, warn() {} },
      configurePendingNoticeMs: 15,
      engineOptions: () => optionsFor("models"),
      startProcess: async () => fake.process,
    });

    try {
      await supervisor.start();
      await supervisor.reconfigure();
      assert.equal(tracked.filter((request) => request.method === "configure").length, 1);
      const cancellation = tracked.find((request) => request.method === "cancelConfigure")!;
      assert.equal(
        fake.requests.filter((request) => request.method === "ackConfigureOutcome").length,
        1,
      );
      assert.equal(
        cancellation.params?.configureRequestId,
        tracked.find((request) => request.method === "configure")?.id,
      );
    } finally {
      await supervisor.dispose();
    }
  },
);

test(
  "a failed cancellation response keeps the configuration queue held until the original result arrives",
  { skip: !appleSilicon, timeout: 10_000 },
  async () => {
    let nextId = 0;
    let configureCount = 0;
    const firstResponse = deferred<unknown>();
    const tracked: Array<{ id: string; method: string }> = [];
    const fake = fakeProcess((method) => {
      const id = String(++nextId);
      tracked.push({ id, method });
      if (method === "configure") {
        configureCount += 1;
        return {
          id,
          response:
            configureCount === 1
              ? firstResponse.promise
              : Promise.resolve(outcome(id, "completed")),
        };
      }
      if (method === "cancelConfigure") {
        return { id, response: Promise.reject(new Error("cancel path unavailable")) };
      }
      return { id, response: Promise.resolve({}) };
    });
    const warnings: string[] = [];
    const supervisor = createOrvletEngineSupervisor({
      executablePath: process.execPath,
      env: {},
      logger: {
        info() {},
        warn(message) {
          warnings.push(message);
        },
      },
      configurePendingNoticeMs: 15,
      engineOptions: () => optionsFor("models"),
      startProcess: async () => fake.process,
    });

    try {
      await supervisor.start();
      const firstReconfigure = supervisor.reconfigure();
      await waitFor(() => tracked.some((request) => request.method === "cancelConfigure"));
      const queuedReconfigure = supervisor.reconfigure();
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(
        configureCount,
        1,
        "a cancel error cannot advance the tail while configure is unresolved",
      );

      firstResponse.resolve(outcome("1", "completed"));
      await Promise.all([firstReconfigure, queuedReconfigure]);
      assert.equal(configureCount, 2);
      assert.ok(warnings.some((message) => message.includes("cancel path unavailable")));
      assert.equal(
        fake.requests.filter((request) => request.method === "ackConfigureOutcome").length,
        2,
      );
    } finally {
      await supervisor.dispose();
    }
  },
);

test(
  "an unknown configure result blocks more settings sends to that generation",
  { skip: !appleSilicon, timeout: 10_000 },
  async () => {
    let nextId = 0;
    const tracked: Array<{
      id: string;
      method: string;
      params?: Record<string, unknown>;
      response: ReturnType<typeof deferred<unknown>>;
    }> = [];
    const fake = fakeProcess((method, params) => {
      const id = String(++nextId);
      const response = deferred<unknown>();
      tracked.push({ id, method, params, response });
      if (method === "cancelConfigure") {
        const originalId = String(params?.configureRequestId);
        const unknown = outcome(originalId, "unknown");
        tracked.find((request) => request.id === originalId)!.response.resolve(unknown);
        response.resolve(unknown);
      }
      return { id, response: response.promise };
    });
    const warnings: string[] = [];
    const supervisor = createOrvletEngineSupervisor({
      executablePath: process.execPath,
      env: {},
      logger: {
        info() {},
        warn(message) {
          warnings.push(message);
        },
      },
      configurePendingNoticeMs: 15,
      engineOptions: () => optionsFor("models"),
      startProcess: async () => fake.process,
    });

    try {
      await supervisor.start();
      await supervisor.reconfigure();
      await supervisor.reconfigure();
      assert.equal(tracked.filter((request) => request.method === "configure").length, 1);
      assert.equal(
        fake.requests.filter((request) => request.method === "ackConfigureOutcome").length,
        1,
      );
      assert.ok(
        warnings.some((message) => message.includes("configure outcome unknown for generation")),
      );
    } finally {
      await supervisor.dispose();
    }
  },
);

test(
  "process death makes an in-flight configure unknown and a fresh generation starts from saved options",
  { skip: !appleSilicon, timeout: 10_000 },
  async () => {
    let selectedFolder = "old";
    let nextId = 0;
    const original = deferred<unknown>();
    const tracked: string[] = [];
    const firstProcess = fakeProcess((method) => {
      const id = String(++nextId);
      tracked.push(method);
      const response = deferred<unknown>();
      if (method === "configure") return { id, response: original.promise };
      if (method === "cancelConfigure") return { id, response: response.promise };
      return { id, response: Promise.resolve({}) };
    });
    const secondProcess = fakeProcess(() => ({ id: "2", response: Promise.resolve({}) }));
    const startOptions: OrvletEngineOptions[] = [];
    const warnings: string[] = [];
    let starts = 0;
    const supervisor = createOrvletEngineSupervisor({
      executablePath: process.execPath,
      env: {},
      logger: {
        info() {},
        warn(message) {
          warnings.push(message);
        },
      },
      configurePendingNoticeMs: 15,
      engineOptions: () => optionsFor(selectedFolder),
      startProcess: async ({ engineOptions }) => {
        startOptions.push(engineOptions);
        starts += 1;
        return starts === 1 ? firstProcess.process : secondProcess.process;
      },
    });

    try {
      await supervisor.start();
      const configuring = supervisor.reconfigure();
      await waitFor(() => tracked.includes("configure"));
      selectedFolder = "latest";
      await waitFor(() => tracked.includes("cancelConfigure"));
      original.reject(new Error("The Orvlet Engine stopped before it answered."));
      firstProcess.exit();
      await configuring;

      await supervisor.start();
      assert.equal(startOptions.length, 2);
      assert.deepEqual(startOptions[1]!.libraryFolders, [{ id: "latest", path: "/latest" }]);
      assert.ok(
        warnings.some((message) => message.includes("configure outcome unknown for generation")),
      );
    } finally {
      await supervisor.dispose();
    }
  },
);
