import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MANAGED_ENGINE_COMPARATORS, MANAGED_ENGINE_RECIPES, managedEngineRequestSchema } from "../packages/shared/src/managed-engine-installs.ts";
import { createManagedEngineManager } from "../packages/desktop/src/main/managedEngines/managedEngineManager.ts";

test("reviewed comparator discovery uses Main status but never widens mutation admission or performs network work", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "row3249-catalog-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let fetches = 0;
  const manager = createManagedEngineManager({ root, logger: { info() {}, warn() {} },
    fetchImpl: async () => { fetches++; throw new Error("Unexpected network operation"); } });
  t.after(() => manager.dispose());
  await manager.start();
  const status = await manager.status();
  assert.deepEqual(status.reviewedComparators, MANAGED_ENGINE_COMPARATORS.filter((entry) => !MANAGED_ENGINE_RECIPES.some((recipe) => recipe.engine === entry.id)));
  for (const entry of status.reviewedComparators!) {
    assert.equal(managedEngineRequestSchema.safeParse({ engine: entry.id }).success, false);
    await assert.rejects(manager.startEngine({ engine: entry.id }), /Unknown managed engine/u);
    await assert.rejects(manager.remove({ engine: entry.id }), /Unknown managed engine/u);
    await assert.rejects(manager.install({ engine: entry.id, revision: "0".repeat(40) }), /resolved official release/u);
  }
  assert.equal(fetches, 0);
});

test("required applicable comparators retain distinct identity, licenses and implementation gaps", () => {
  const ids = MANAGED_ENGINE_COMPARATORS.map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ["lmstudio-llmster", "rapid-mlx", "mlx-serve", "mtplx", "vllm-metal", "sglang"]) assert.ok(ids.includes(id));
  const native = MANAGED_ENGINE_COMPARATORS.find((e) => e.id === "mlx-serve")!;
  assert.equal(native.sourceUrl, "https://github.com/ddalcu/mlx-serve");
  assert.equal(native.license, "MIT");
  for (const id of ["vllm-metal", "sglang"]) {
    const entry = MANAGED_ENGINE_COMPARATORS.find((e) => e.id === id)!;
    assert.match(entry.upstreamPlatforms, /Apple Silicon/u);
    assert.equal(entry.managedState, "recipe-pending");
    assert.match(entry.reviewedCommit!, /^[a-f0-9]{40}$/u);
  }
});
