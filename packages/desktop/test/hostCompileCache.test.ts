// Run with: node --import tsx --test packages/desktop/test/hostCompileCache.test.ts
// Local Host V8 compile cache (specs/standalone-desktop.md, "Local Host compile cache").
import assert from "node:assert/strict";
import * as nodeModule from "node:module";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  HOST_COMPILE_CACHE_FLUSH_DELAY_MS,
  HOST_COMPILE_CACHE_PRUNE_DELAY_MS,
  enableHostCompileCache,
  hostCompileCacheVersionSegment,
  pruneOtherHostCompileCacheVersions,
  resolveHostCompileCacheDir,
  runHostBootstrap,
  type CompileCacheModule,
  type HostBootstrapDependencies,
} from "../src/host/hostCompileCache.js";

const CONFIG = join(tmpdir(), "orvlet-host-cc-test", ".orvlet", "v2");

function fakeModule(status = 1): CompileCacheModule & { calls: string[]; flushes: number } {
  const fake = {
    calls: [] as string[],
    flushes: 0,
    enableCompileCache(directory: string) {
      fake.calls.push(directory);
      return { status, directory };
    },
    flushCompileCache() {
      fake.flushes += 1;
    },
  };
  return fake;
}

function bootstrapDeps(overrides: Partial<HostBootstrapDependencies> = {}) {
  const timers: Array<{ delayMs: number; callback: () => void; unrefed: boolean }> = [];
  const order: string[] = [];
  const compileCacheModule = fakeModule();
  const deps: HostBootstrapDependencies = {
    getAppConfigDir: () => CONFIG,
    version: "3.4.5",
    env: {},
    compileCacheModule,
    importHost: async () => {
      order.push("import");
    },
    setTimer: (callback, delayMs) => {
      const timer = { delayMs, callback, unrefed: false };
      timers.push(timer);
      return { unref: () => (timer.unrefed = true) };
    },
    readdir: async () => [],
    rm: async () => undefined,
    ...overrides,
  };
  return { deps, timers, order, compileCacheModule };
}

test("the cache directory is under the app config dir with a version segment", () => {
  assert.equal(resolveHostCompileCacheDir(CONFIG, "3.4.5"), join(CONFIG, "cache", "host-compile", "3.4.5"));
  assert.equal(resolveHostCompileCacheDir("relative/dir", "1.0.0"), undefined);
  assert.equal(resolveHostCompileCacheDir("", "1.0.0"), undefined);
  assert.equal(hostCompileCacheVersionSegment("1.2.3-beta+build.4"), "1.2.3-beta_build.4");
  assert.equal(hostCompileCacheVersionSegment("../../etc"), "__.._etc");
  assert.equal(hostCompileCacheVersionSegment("  "), "unknown");
  for (const version of ["../x", "..", "a/b", "a\\b"]) {
    const dir = resolveHostCompileCacheDir(CONFIG, version)!;
    assert.ok(dir.startsWith(join(CONFIG, "cache", "host-compile") + "/"), dir);
    assert.equal(dir.split("/").length, join(CONFIG, "cache", "host-compile").split("/").length + 1);
  }
});

test("bootstrap enables the cache with the data-root path, then imports the Host and schedules flush and prune", async () => {
  const fake = fakeModule();
  const order: string[] = [];
  const { deps, timers } = bootstrapDeps({
    compileCacheModule: {
      enableCompileCache: (directory) => {
        order.push("enable");
        return fake.enableCompileCache!(directory);
      },
      flushCompileCache: () => fake.flushCompileCache!(),
    },
    importHost: async () => {
      order.push("import");
    },
  });
  const result = await runHostBootstrap(deps);
  assert.deepEqual(result, { enabled: true, directory: join(CONFIG, "cache", "host-compile", "3.4.5") });
  assert.deepEqual(fake.calls, [join(CONFIG, "cache", "host-compile", "3.4.5")]);
  assert.deepEqual(order, ["enable", "import"]);
  assert.deepEqual(
    timers.map((timer) => [timer.delayMs, timer.unrefed]),
    [
      [HOST_COMPILE_CACHE_FLUSH_DELAY_MS, true],
      [HOST_COMPILE_CACHE_PRUNE_DELAY_MS, true],
    ],
  );
  timers[0]!.callback();
  assert.equal(fake.flushes, 1);
});

test("NODE_DISABLE_COMPILE_CACHE skips the cache but still imports the Host", async () => {
  const { deps, timers, order, compileCacheModule } = bootstrapDeps({
    env: { NODE_DISABLE_COMPILE_CACHE: "1" },
  });
  const result = await runHostBootstrap(deps);
  assert.deepEqual(result, { enabled: false, reason: "disabled" });
  assert.deepEqual(compileCacheModule.calls, []);
  assert.deepEqual(order, ["import"]);
  assert.deepEqual(timers, []);
});

test("a throwing enable, a failed status, a missing API or a throwing data root never stop the import", async () => {
  const throwing = bootstrapDeps({
    compileCacheModule: {
      enableCompileCache: () => {
        throw new Error("EACCES: permission denied");
      },
    },
  });
  assert.deepEqual(await runHostBootstrap(throwing.deps), { enabled: false, reason: "failed" });
  assert.deepEqual(throwing.order, ["import"]);

  const failed = bootstrapDeps({ compileCacheModule: fakeModule(0) });
  assert.deepEqual(await runHostBootstrap(failed.deps), { enabled: false, reason: "failed" });
  assert.deepEqual(failed.order, ["import"]);
  assert.deepEqual(failed.timers, []);

  const missing = bootstrapDeps({ compileCacheModule: {} });
  assert.deepEqual(await runHostBootstrap(missing.deps), { enabled: false, reason: "unavailable" });
  assert.deepEqual(missing.order, ["import"]);

  const noRoot = bootstrapDeps({
    getAppConfigDir: () => {
      throw new Error("no home");
    },
  });
  assert.deepEqual(await runHostBootstrap(noRoot.deps), { enabled: false, reason: "no-directory" });
  assert.deepEqual(noRoot.compileCacheModule.calls, []);
  assert.deepEqual(noRoot.order, ["import"]);
});

test("a Host import failure still propagates as before", async () => {
  const { deps } = bootstrapDeps({
    importHost: async () => {
      throw new Error("host failed to load");
    },
  });
  await assert.rejects(runHostBootstrap(deps), /host failed to load/);
});

test("NODE_COMPILE_CACHE in the Host environment is left exactly as it was", () => {
  const leaky: CompileCacheModule = {
    enableCompileCache: (directory) => {
      env.NODE_COMPILE_CACHE = directory;
      return { status: 1, directory };
    },
  };
  const env: NodeJS.ProcessEnv = {};
  assert.equal(enableHostCompileCache({ appConfigDir: CONFIG, version: "1", env, compileCacheModule: leaky }).enabled, true);
  assert.equal(Object.prototype.hasOwnProperty.call(env, "NODE_COMPILE_CACHE"), false);

  env.NODE_COMPILE_CACHE = "/user/choice";
  enableHostCompileCache({ appConfigDir: CONFIG, version: "1", env, compileCacheModule: leaky });
  assert.equal(env.NODE_COMPILE_CACHE, "/user/choice");
});

test("the real node:module API fails safely on an unwritable directory and enables a fresh one", () => {
  const root = mkdtempSync(join(tmpdir(), "orvlet-host-cc-real-"));
  try {
    // A file where the cache folder should be makes the directory unwritable.
    const blocked = join(root, "blocked", "v2");
    mkdirSync(join(root, "blocked"));
    writeFileSync(blocked, "not a directory");
    const env: NodeJS.ProcessEnv = {};
    const failed = enableHostCompileCache({
      appConfigDir: blocked,
      version: "1.0.0",
      env,
      compileCacheModule: nodeModule as unknown as CompileCacheModule,
    });
    assert.deepEqual(failed, { enabled: false, reason: "failed" });
    assert.equal(env.NODE_COMPILE_CACHE, undefined);

    // A fresh directory is created by Node and enabled; the process environment is not changed.
    const fresh = join(root, "fresh", ".orvlet", "v2");
    const hadVariable = Object.prototype.hasOwnProperty.call(process.env, "NODE_COMPILE_CACHE");
    const enabled = enableHostCompileCache({
      appConfigDir: fresh,
      version: "1.0.0",
      env: process.env,
      compileCacheModule: nodeModule as unknown as CompileCacheModule,
    });
    assert.deepEqual(enabled, { enabled: true, directory: join(fresh, "cache", "host-compile", "1.0.0") });
    assert.equal(Object.prototype.hasOwnProperty.call(process.env, "NODE_COMPILE_CACHE"), hadVariable);
    assert.ok(readdirSync(join(fresh, "cache", "host-compile", "1.0.0")).length >= 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pruning removes only other versions inside host-compile", async () => {
  const root = mkdtempSync(join(tmpdir(), "orvlet-host-cc-prune-"));
  try {
    const config = join(root, ".orvlet", "v2");
    const folder = join(config, "cache", "host-compile");
    for (const name of ["1.0.0", "2.0.0", "3.4.5"]) {
      mkdirSync(join(folder, name, "v24.14.0-arm64"), { recursive: true });
    }
    mkdirSync(join(config, "cache", "storage-preparation"), { recursive: true });
    const removed = await pruneOtherHostCompileCacheVersions(config, "3.4.5", { readdir, rm });
    assert.deepEqual(removed.sort(), ["1.0.0", "2.0.0"]);
    assert.deepEqual(readdirSync(folder), ["3.4.5"]);
    assert.deepEqual(readdirSync(join(config, "cache")).sort(), ["host-compile", "storage-preparation"]);
    assert.deepEqual(await pruneOtherHostCompileCacheVersions(join(root, "missing"), "3.4.5", { readdir, rm }), []);
    assert.deepEqual(await pruneOtherHostCompileCacheVersions("relative", "3.4.5", { readdir, rm }), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
