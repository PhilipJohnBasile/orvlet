import assert from "node:assert/strict";
import test from "node:test";
import { modelLibraryFoldersSchema } from "../packages/shared/src/model-library-folders.ts";
import {
  appSettingsSchema,
  appSettingsPatchSchema,
} from "../packages/shared/src/validationAppSettings.ts";
import {
  buildOrvletEngineOptions,
  createOrvletEngineSupervisor,
} from "../packages/desktop/src/main/orvletEngine.ts";
import type { OrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";
import { orvletEngineStatusSchema } from "../packages/shared/src/orvlet-engine.ts";
import { libraryActions } from "../packages/ui/src/settings/model-library/modelLibraryShared.ts";

async function waitFor(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!ready()) {
    if (Date.now() >= deadline) throw new Error("The fake Engine did not receive its tracked configuration.");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

function engineStatus() {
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


test("stored folder migration preserves other settings and strict writes reject invalid roots", () => {
  assert.deepEqual(
    appSettingsSchema.parse({ orvletModelsDirectory: "/managed" }).orvletModelLibraryFolders,
    [],
  );
  const migrated = appSettingsSchema.parse({
    orvletModelsDirectory: "/managed",
    orvletModelLibraryFolders: "invalid",
  });
  assert.deepEqual(migrated.orvletModelLibraryFolders, []);
  assert.equal(migrated.orvletModelsDirectory, "/managed");
  for (const value of [
    [{ id: "a", path: "relative" }],
    [{ id: "../a", path: "/a" }],
    [{ id: "a", path: "/a/../b" }],
    [
      { id: "a", path: "/a" },
      { id: "b", path: "/a/" },
    ],
    [
      { id: "a", path: "/a" },
      { id: "a", path: "/b" },
    ],
    [{ id: "a", path: "/a\n" }],
    [{ id: "a", path: "//" }],
    Array.from({ length: 33 }, (_, i) => ({ id: `r${i}`, path: `/r${i}` })),
    Array.from({ length: 5 }, (_, i) => ({ id: `r${i}`, path: `/r${i}${"x".repeat(4090)}` })),
  ])
    assert.equal(
      appSettingsPatchSchema.safeParse({ orvletModelLibraryFolders: value }).success,
      false,
    );
});

test("saved order survives JSON roundtrip and Main options preserve managed destinations", () => {
  const folders = [
    { id: "second", path: "/second" },
    { id: "first", path: "/first" },
  ];
  const settings = appSettingsSchema.parse(
    JSON.parse(
      JSON.stringify({ orvletModelsDirectory: "/managed", orvletModelLibraryFolders: folders }),
    ),
  );
  assert.deepEqual(settings.orvletModelLibraryFolders, folders);
  const options = buildOrvletEngineOptions(settings, "/data", "/home");
  assert.deepEqual(options.libraryFolders, folders);
  assert.equal(options.modelsDirectory, "/managed");
  assert.equal(options.adaptersDirectory, "/data/adapters");
  assert.deepEqual(modelLibraryFoldersSchema.parse(folders.toReversed()), folders.toReversed());
  const actions = libraryActions({
    id: "library/first/model",
    name: "model",
    source: "library",
    path: "/managed/nested",
    format: "mlx",
    sizeBytes: 0,
    kind: "chat",
    readiness: "",
    deletable: true,
  });
  assert.equal(actions.canDelete, false);
  assert.match(actions.removalHint!, /files remain/);
});

test(
  "explicit refresh waits for current saved options to be acknowledged before discovery",
  { timeout: 10_000 },
  async () => {
    let folders = [{ id: "old", path: "/old" }];
    const requests: Array<{ method: string; params: unknown }> = [];
    let acknowledge: (() => void) | undefined;
    const fake: OrvletEngineProcess = {
      pid: 4242,
      port: 50_001,
      version: "0.1.0",
      capabilities: ["model-library-folders"],
      async request(method, params) {
        if (method !== "ackConfigureOutcome") requests.push({ method, params });
        if (method === "configure")
          await new Promise<void>((resolve) => {
            acknowledge = resolve;
          });
        return method === "listModels" ? [] : {};
      },
      onStatus: () => () => {},
      onDownloads: () => () => {},
      onExit: () => () => {},
      async stop() {},
    };
    let configurationId = 0;
    fake.requestTracked = (method, params) => {
      const id = `configuration-${++configurationId}`;
      return { id, response: fake.request(method, params).then(() => ({
        configureRequestId: id, state: "completed", mutationApplied: true, status: engineStatus(),
      })) };
    };
    const supervisor = createOrvletEngineSupervisor({
      executablePath: process.execPath,
      env: {},
      logger: { info() {}, warn() {} },
      engineOptions: () =>
        buildOrvletEngineOptions({ orvletModelLibraryFolders: folders }, "/data", "/home"),
      startProcess: async () => fake,
    });
    try {
      await supervisor.start();
      requests.length = 0;
      folders = [{ id: "new", path: "/new" }];
      const refreshing = supervisor.listModels(true);
      await waitFor(() => !!acknowledge);
      assert.deepEqual(
        requests.map((request) => request.method),
        ["configure"],
      );
      assert.deepEqual(
        (requests[0]!.params as { options: { libraryFolders: unknown } }).options.libraryFolders,
        folders,
      );
      acknowledge();
      assert.deepEqual(await refreshing, []);
      assert.deepEqual(
        requests.map((request) => request.method),
        ["configure", "listModels"],
      );
    } finally {
      await supervisor.dispose();
    }
  },
);

test(
  "a delayed older settings read cannot overwrite a newer folder configuration",
  { timeout: 10_000 },
  async () => {
    let folders = [{ id: "old", path: "/old" }];
    let delay = false;
    let finishRead: (() => void) | undefined;
    const applied: unknown[] = [];
    const fake: OrvletEngineProcess = {
      pid: 4242,
      port: 50_001,
      version: "0.1.0",
      capabilities: ["model-library-folders"],
      async request(method, params) {
        if (method === "configure")
          applied.push((params as { options: { libraryFolders: unknown } }).options.libraryFolders);
        return method === "listModels" ? [] : {};
      },
      onStatus: () => () => {},
      onDownloads: () => () => {},
      onExit: () => () => {},
      async stop() {},
    };
    let configurationId = 0;
    fake.requestTracked = (method, params) => {
      const id = `configuration-${++configurationId}`;
      return { id, response: fake.request(method, params).then(() => ({
        configureRequestId: id, state: "completed", mutationApplied: true, status: engineStatus(),
      })) };
    };
    const supervisor = createOrvletEngineSupervisor({
      executablePath: process.execPath,
      env: {},
      logger: { info() {}, warn() {} },
      startProcess: async () => fake,
      engineOptions: async () => {
        const snapshot = folders;
        if (delay) {
          delay = false;
          await new Promise<void>((resolve) => {
            finishRead = resolve;
          });
        }
        return buildOrvletEngineOptions({ orvletModelLibraryFolders: snapshot }, "/data", "/home");
      },
    });
    try {
      await supervisor.start();
      delay = true;
      const previous = supervisor.reconfigure();
      await waitFor(() => !!finishRead);
      folders = [{ id: "new", path: "/new" }];
      const current = supervisor.listModels(true);
      finishRead();
      await Promise.all([previous, current]);
      assert.deepEqual(applied, [[{ id: "old", path: "/old" }], folders]);
    } finally {
      await supervisor.dispose();
    }
  },
);
