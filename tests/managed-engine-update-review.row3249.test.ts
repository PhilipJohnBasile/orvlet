import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { managedEngineRecipe, type ManagedEngineRecord } from "../packages/shared/src/managed-engine-installs.ts";
import { buildManagedEnginePreview } from "../packages/desktop/src/main/managedEngines/managedEngineSetup.ts";
import { createManagedEngineManager } from "../packages/desktop/src/main/managedEngines/managedEngineManager.ts";

test("kept artifact reuse rejects a different digest and accepts identical provenance", async () => {
  const recipe = managedEngineRecipe("mlx-serve");
  const revision = recipe.revisions[0]!;
  const previous = { revision: revision.commit, tag: revision.tag, artifact: revision.artifact };
  const record = { current: { revision: "f".repeat(40), tag: "newer" }, previous } as ManagedEngineRecord;
  const preview = (offered: typeof revision) => buildManagedEnginePreview({
    recipe, revision: offered, record, damaged: false, buildDirectory: "/owned/build",
    engineRoot: "/owned", tools: {}, environment: {}, isExecutable: async () => true,
    freeBytes: 100 * 1024 ** 3, offline: false,
  });
  const mismatch = await preview({ ...revision, artifact: { ...revision.artifact!, sha256: "0".repeat(64) } });
  assert.equal(mismatch.kind, "swap");
  assert.ok(mismatch.blockers.some(reason => /kept.*artifact/iu.test(reason)));
  const equal = await preview(revision);
  assert.equal(equal.kind, "swap");
  assert.equal(equal.blockers.some(reason => /kept.*artifact/iu.test(reason)), false);
  assert.deepEqual(record.previous, previous, "preview never rewrites retained provenance");
});

test("channel workflow rejects a historical development pin and stale confirmation after a channel change", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "managed-review-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const recipe = { ...managedEngineRecipe("llama.cpp"), revisions: [
    { tag: "v0.7.0", commit: "a".repeat(40) }, { tag: "b12478", commit: "b".repeat(40) },
  ] };
  const latest = { id: 42, tag_name: "v1.0.0", name: "v1.0.0", draft: false, prerelease: false,
    html_url: "https://github.com/ggml-org/llama.cpp/releases/tag/v1.0.0",
    published_at: "2026-11-13T10:20:00Z", assets: [] };
  const manager = createManagedEngineManager({ root, recipes: [recipe], logger: { info() {}, warn() {} },
    isExecutable: async () => false, readEnvironment: async () => ({}),
    fetchImpl: (async url => new Response(JSON.stringify(String(url).includes("?per_page=") ? [latest]
      : String(url).includes("/commits/") ? { sha: "c".repeat(40) } : latest))) as typeof fetch,
  });
  t.after(() => manager.dispose());
  await manager.start();
  await assert.rejects(manager.preview({ engine: "llama.cpp", revision: "b".repeat(40), channel: "stable" }), /official.*channel|channel.*official/iu);
  await manager.resolveLatest({ engine: "llama.cpp" });
  await assert.rejects(manager.preview({ engine: "llama.cpp", revision: "b".repeat(40) }), /official.*channel|channel.*official/iu);
  assert.equal((await manager.preview({ engine: "llama.cpp", revision: "c".repeat(40), channel: "stable" })).revision.commit, "c".repeat(40));
  await manager.setReleaseChannel({ engine: "llama.cpp", channel: "preview" });
  await assert.rejects(manager.install({ engine: "llama.cpp", revision: "c".repeat(40), channel: "stable" }), /resolved|channel/iu);
  await assert.rejects(manager.install({ engine: "llama.cpp", revision: "a".repeat(40) }), /official.*channel|channel.*official/iu);
  assert.equal((await manager.status()).engines[0]!.current, undefined);
});
