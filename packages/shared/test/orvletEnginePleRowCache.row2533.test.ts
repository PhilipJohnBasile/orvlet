// Run with: pnpm exec tsx --test packages/shared/test/orvletEnginePleRowCache.row2533.test.ts
// Row 2533: the Settings choice for the streamed n-gram row cache reaches the engine options,
// including the explicit off value, and an invalid stored value is never forwarded.
import assert from "node:assert/strict";
import test from "node:test";
import { buildOrvletEngineOptions } from "../src/orvlet-engine-options.ts";

const base = { orvletModelsDirectory: "/models", orvletModelLibraryFolders: [] };

test("row 2533: a chosen cache size is sent to the engine as pleRowCacheMiB", () => {
  for (const mib of [16, 64, 256, 1024]) {
    assert.equal(buildOrvletEngineOptions({ ...base, orvletEnginePleRowCacheMiB: mib }, "/data", "/home").pleRowCacheMiB, mib);
  }
});

test("row 2533: zero is sent explicitly because it means off (load the whole table)", () => {
  assert.equal(buildOrvletEngineOptions({ ...base, orvletEnginePleRowCacheMiB: 0 }, "/data", "/home").pleRowCacheMiB, 0);
});

test("row 2533: absent or out-of-range values keep the engine default", () => {
  for (const value of [undefined, -1, 1_048_577, 1.5, Number.NaN]) {
    assert.equal(buildOrvletEngineOptions({ ...base, orvletEnginePleRowCacheMiB: value }, "/data", "/home").pleRowCacheMiB, undefined);
  }
});
