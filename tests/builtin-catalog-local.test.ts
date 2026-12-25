// The built-in provider catalog is bundled and read locally: no refresh request, no background timer, no
// endpoint-scoped cache or refresh control file (specs/vendor-service-removal.md).
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { resolveOrvletBuiltinCachePaths } from "../packages/provider-node/src/orvlet-builtin-cache-paths.js";
import { NodeProviderConfigRuntime } from "../packages/provider-node/src/provider-config-runtime.js";

const bundled = fileURLToPath(new URL("../config/provider/orvlet-builtin.json", import.meta.url));

test("the active built-in copy has a stable local path and no refresh control file", () => {
  const paths = resolveOrvletBuiltinCachePaths({
    environmentConfigRoot: "/cfg",
    platform: "darwin-aarch64",
    appVersion: "1.0.0",
  });
  assert.deepEqual(paths, {
    activeFilePath: join(
      "/cfg",
      "runtime",
      "provider",
      "darwin-aarch64",
      "1.0.0",
      "endpoint-local",
      "orvlet-builtin.json",
    ),
  });
});

test("starting the provider config runtime schedules no timer and exposes no refresh", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-builtin-"));
  const activeFilePath = resolveOrvletBuiltinCachePaths({
    environmentConfigRoot: dir,
    platform: "test-arch",
    appVersion: "1.0.0",
  }).activeFilePath;
  const originalSetInterval = globalThis.setInterval;
  let intervals = 0;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    intervals += 1;
    return originalSetInterval(...args);
  }) as typeof setInterval;
  const runtime = new NodeProviderConfigRuntime({
    orvletBuiltinFilePath: bundled,
    orvletBuiltinActiveFilePath: activeFilePath,
    personalFilePath: join(dir, "provider_config.json"),
    personalPollingIntervalMs: false,
    watch: false,
  });
  try {
    await runtime.start();
    assert.equal(intervals, 0);
    for (const retired of ["refreshOrvletBuiltin", "onDidCheckOrvletBuiltin"])
      assert.equal(retired in runtime, false, retired);
    assert.deepEqual(await readdir(join(activeFilePath, "..")), ["orvlet-builtin.json"]);
  } finally {
    globalThis.setInterval = originalSetInterval;
    runtime.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a catalog that neither copy can supply fails with one readable reason per copy", async () => {
  const { writeFile } = await import("node:fs/promises");
  const { NodeOrvletBuiltinProviderConfigSource } = await import(
    "../packages/provider-node/src/orvlet-builtin-provider-config-source.js"
  );
  const directory = await mkdtemp(join(tmpdir(), "orvlet-builtin-unavailable-"));
  const activeFilePath = join(directory, "active", "orvlet-builtin.json");
  const source = new NodeOrvletBuiltinProviderConfigSource({
    bundledFilePath: join(directory, "missing.json"),
    activeFilePath,
    watch: false,
  });
  try {
    await assert.rejects(source.read(), (error: Error) => {
      assert.equal(
        error.message,
        "Orvlet could not read its built-in provider catalog (bundled copy: missing; active copy: missing). Reinstall Orvlet, or rebuild the agent bundle if this is a development build.",
      );
      return true;
    });
    await writeFile(activeFilePath, "not json", "utf8");
    await assert.rejects(source.read(), /bundled copy: missing; active copy: not valid JSON\)/);
  } finally {
    source.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
