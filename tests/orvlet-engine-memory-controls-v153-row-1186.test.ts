import assert from "node:assert/strict";
import test from "node:test";
import { appSettingsPatchSchema, appSettingsSchema } from "../packages/shared/src/validationAppSettings.ts";
import { buildOrvletEngineOptions } from "../packages/shared/src/orvlet-engine-options.ts";
import {
  ORVLET_ENGINE_MEMORY_LIMITS,
  orvletEngineCacheLimitBytesSchema,
  orvletEngineMemoryLimitBytesSchema,
  orvletEngineWiredLimitBytesSchema,
} from "../packages/shared/src/orvlet-engine-memory-controls-v153-row-1186.ts";

test("MLX memory, cache, and wired limits enforce the shared bounds", () => {
  assert.equal(orvletEngineMemoryLimitBytesSchema.parse(ORVLET_ENGINE_MEMORY_LIMITS.minLimitBytes), 256 * 1024 * 1024);
  assert.equal(orvletEngineWiredLimitBytesSchema.parse(ORVLET_ENGINE_MEMORY_LIMITS.maxLimitBytes), 1024 ** 4);
  assert.equal(orvletEngineCacheLimitBytesSchema.parse(0), 0);
  for (const schema of [orvletEngineMemoryLimitBytesSchema, orvletEngineWiredLimitBytesSchema]) {
    assert.equal(schema.safeParse(ORVLET_ENGINE_MEMORY_LIMITS.minLimitBytes - 1).success, false);
    assert.equal(schema.safeParse(ORVLET_ENGINE_MEMORY_LIMITS.maxLimitBytes + 1).success, false);
  }
  assert.equal(orvletEngineCacheLimitBytesSchema.safeParse(-1).success, false);
  assert.equal(orvletEngineCacheLimitBytesSchema.safeParse(ORVLET_ENGINE_MEMORY_LIMITS.maxLimitBytes + 1).success, false);
});

test("persisted MLX limits salvage invalid fields without discarding unrelated settings", () => {
  const settings = appSettingsSchema.parse({
    recentProjects: ["/tmp/project"],
    orvletEngineMemoryLimitBytes: 2 * ORVLET_ENGINE_MEMORY_LIMITS.minLimitBytes,
    orvletEngineCacheLimitBytes: ORVLET_ENGINE_MEMORY_LIMITS.maxLimitBytes + 1,
    orvletEngineWiredLimitBytes: ORVLET_ENGINE_MEMORY_LIMITS.minLimitBytes,
  });
  assert.equal(settings.recentProjects[0], "/tmp/project");
  assert.equal(settings.orvletEngineMemoryLimitBytes, 2 * ORVLET_ENGINE_MEMORY_LIMITS.minLimitBytes);
  assert.equal(settings.orvletEngineCacheLimitBytes, undefined);
  assert.equal(settings.orvletEngineWiredLimitBytes, ORVLET_ENGINE_MEMORY_LIMITS.minLimitBytes);
});

test("settings patches and engine options carry validated MLX caps and allow clearing them", () => {
  const memoryLimit = 2 * ORVLET_ENGINE_MEMORY_LIMITS.minLimitBytes;
  const cacheLimit = 0;
  const wiredLimit = 4 * ORVLET_ENGINE_MEMORY_LIMITS.minLimitBytes;
  assert.deepEqual(
    appSettingsPatchSchema.parse({
      orvletEngineMemoryLimitBytes: memoryLimit,
      orvletEngineCacheLimitBytes: cacheLimit,
      orvletEngineWiredLimitBytes: wiredLimit,
    }),
    {
      orvletEngineMemoryLimitBytes: memoryLimit,
      orvletEngineCacheLimitBytes: cacheLimit,
      orvletEngineWiredLimitBytes: wiredLimit,
    },
  );
  assert.equal(appSettingsPatchSchema.safeParse({ orvletEngineCacheLimitBytes: -1 }).success, false);
  const cleared = appSettingsPatchSchema.parse({
    orvletEngineMemoryLimitBytes: undefined,
    orvletEngineCacheLimitBytes: undefined,
    orvletEngineWiredLimitBytes: undefined,
  });
  assert.equal(Object.hasOwn(cleared, "orvletEngineMemoryLimitBytes"), true);
  assert.equal(cleared.orvletEngineMemoryLimitBytes, undefined);
  const options = buildOrvletEngineOptions(
    {
      orvletEngineMemoryLimitBytes: memoryLimit,
      orvletEngineCacheLimitBytes: cacheLimit,
      orvletEngineWiredLimitBytes: wiredLimit,
    },
    "/tmp/orvlet-data",
    "/Users/tester",
  );
  assert.equal(options.memoryLimitBytes, memoryLimit);
  assert.equal(options.cacheLimitBytes, cacheLimit);
  assert.equal(options.wiredLimitBytes, wiredLimit);
});


test("public options reject invalid caps atomically and preserve explicit zero/default removal", async () => {
  const { orvletEngineOptionsSchema } = await import("../packages/shared/src/orvlet-engine.ts");
  const base = buildOrvletEngineOptions({}, "/tmp/owned", "/tmp/owned");
  assert.equal(Object.hasOwn(base, "memoryLimitBytes"), false);
  assert.equal(orvletEngineOptionsSchema.parse({ ...base, cacheLimitBytes: 0 }).cacheLimitBytes, 0);
  for (const value of [-1, 0.5, true, "512", 1024 ** 4 + 1]) {
    assert.equal(appSettingsPatchSchema.safeParse({ orvletEngineCacheLimitBytes: value }).success, false);
    assert.equal(orvletEngineOptionsSchema.safeParse({ ...base, cacheLimitBytes: value }).success, false);
  }
  assert.throws(() => buildOrvletEngineOptions({ orvletEngineMemoryLimitBytes: -1 }, "/tmp/owned", "/tmp/owned"));
  const removed = appSettingsPatchSchema.parse({ orvletEngineMemoryLimitBytes: undefined });
  assert.equal(Object.hasOwn(removed, "orvletEngineMemoryLimitBytes"), true);
});

test("buffer clearing is a separate zero-argument public operation", async () => {
  const { hostOrvletEngineRequestSchema } = await import("../packages/shared/src/orvlet-engine.ts");
  const request = { type: "orvlet-engine-request", requestId: "00000000-0000-4000-8000-000000000001", operation: "clearMLXBufferCache" };
  assert.equal(hostOrvletEngineRequestSchema.safeParse(request).success, true);
  for (const extra of [{ partition: "default" }, { model: "m" }, { logLimit: 0 }, { arbitrary: true }])
    assert.equal(hostOrvletEngineRequestSchema.safeParse({ ...request, ...extra }).success, false);
  assert.equal(hostOrvletEngineRequestSchema.safeParse({ ...request, operation: "clearCache", partition: "default" }).success, true);
});
