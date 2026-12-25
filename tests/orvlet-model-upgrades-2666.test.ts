// Row 2666: previous revisions kept as backups, cleared, and the first-run upgrade check (specs/model-revision-store.md).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { answerOrvletEngineRequest } from "../packages/desktop/src/main/orvletEngineRequests.ts";
import type { OrvletEngineSupervisor } from "../packages/desktop/src/main/orvletEngine.ts";
import { hostOrvletEngineRequestSchema, hostOrvletEngineResultSchema } from "../packages/shared/src/orvlet-engine.ts";
import { clearModelBackups, readModelBackups } from "../packages/desktop/src/main/orvletModelBackups.js";
import { createModelUpgradeScheduler } from "../packages/desktop/src/main/orvletModelUpgradeScheduler.js";

const digest = (letter: string) => letter.repeat(64);

async function tree() {
  const root = await mkdtemp(join(tmpdir(), "orvlet-2666-"));
  const revisions = join(root, ".revisions");
  await mkdir(join(revisions, digest("a")), { recursive: true });
  await mkdir(join(revisions, digest("b")), { recursive: true });
  await writeFile(join(revisions, digest("a"), "weights.bin"), Buffer.alloc(1200));
  await writeFile(join(revisions, digest("b"), "weights.bin"), Buffer.alloc(800));
  await symlink(join(revisions, digest("b")), join(root, "owner--tiny"), "dir");
  await writeFile(join(root, ".revisions", ".previous-owner--tiny"), digest("a"));
  await writeFile(
    join(revisions, digest("b"), ".orvlet-model.json"),
    JSON.stringify({ repository: "owner/tiny", revision: digest("b"), source: "huggingface", files: [] }),
  );
  const models = [
    {
      id: "orvlet/owner--tiny",
      name: "owner--tiny",
      source: "orvlet",
      format: "mlx",
      path: join(root, "owner--tiny"),
      repository: "owner/tiny",
      deletable: true,
    },
  ] as never;
  return { root, models };
}

test("only an unlinked revision counts as a backup, and clearing keeps the installed one", async () => {
  const { root, models } = await tree();
  const backups = await readModelBackups(models);
  assert.equal(backups.items.length, 1);
  assert.equal(backups.items[0]?.revision, digest("a"));
  assert.deepEqual(backups.items[0]?.folders, ["owner--tiny"]);
  assert.equal(backups.items[0]?.bytes, 1200);
  assert.equal(backups.totalBytes, 1200);

  const cleared = await clearModelBackups(models);
  assert.deepEqual(cleared, { totalBytes: 0, items: [] });
  // The installed revision and its link are untouched; the marker that named the backup is gone.
  assert.equal((await readFile(join(root, ".revisions", digest("b"), "weights.bin"))).length, 800);
  assert.equal((await readFile(join(root, "owner--tiny", "weights.bin"))).length, 800);
  await assert.rejects(readFile(join(root, ".revisions", ".previous-owner--tiny")));
});

test("the first-run check upgrades an older installed model and records the result", async () => {
  const { root, models } = await tree();
  const stateFile = join(root, "model-upgrades.json");
  const calls: unknown[] = [];
  const supervisor = {
    unavailableReason: async () => null,
    listModels: async () => models,
    library: async (method: string, params?: Record<string, unknown>) => {
      if (method === "modelDetails") return { revision: digest("c") };
      if (method === "upgradeModel") {
        calls.push(params);
        return { id: "download-1", phase: "queued" };
      }
      if (method === "listDownloads") return [{ id: "download-1", phase: "completed", note: null }];
      throw new Error(`unexpected ${method}`);
    },
  };
  const scheduler = createModelUpgradeScheduler({ supervisor, dataRoot: root, runtimeVersion: "test+arm64", stateFile });
  assert.equal(scheduler.status().checkedAt, 0);
  const result = await scheduler.checkNow();
  assert.equal(result.running, false);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0]?.upgradeAvailable, true);
  assert.equal(result.items[0]?.latestRevision, digest("c"));
  assert.deepEqual(result.upgraded, [
    { folder: "owner--tiny", fromRevision: digest("b"), toRevision: digest("c"), note: "The previous revision is kept as a backup." },
  ]);
  assert.deepEqual(calls, [
    { source: "huggingface", repository: "owner/tiny", id: "owner--tiny", format: "mlx" },
  ]);
  const persisted = JSON.parse(await readFile(stateFile, "utf8")) as { checkedAt: number };
  assert.ok(persisted.checkedAt > 0, "the result is persisted for the next window and launch");
});

test("per-model upgrade review binds a managed GGUF file to its exact folder, hub and revision", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-a1-upgrade-review-"));
  const folder = "modelscope--owner--tiny-Q4_K_M";
  const modelFile = "tiny-Q4_K_M.gguf";
  const id = `orvlet/${folder}/${modelFile}`;
  const from = "a".repeat(40), to = "b".repeat(40);
  const install = join(root, folder);
  try {
    await mkdir(install);
    const manifest = { repository: "owner/tiny", source: "modelscope", revision: from, format: "gguf",
      variant: modelFile, projector: "mmproj.gguf", files: [{ path: modelFile }] };
    const manifestPath = join(install, ".orvlet-model.json");
    await writeFile(manifestPath, JSON.stringify(manifest));
    const calls: Array<{ method: string; input: unknown }> = [];
    const supervisor = {
      state: () => ({ process: "running", generation: 1 }),
      listModelsIfRunning: async () => [{
        id, source: "orvlet", path: join(install, modelFile), repository: "owner/tiny", format: "gguf",
      }],
      library: async (method: string, input: unknown) => {
        calls.push({ method, input });
        assert.equal(method, "modelDetails");
        return {
          id: "owner/tiny", source: "modelscope", format: "gguf", revision: to,
          gated: "", license: { category: "permissive", summary: "Test license", requiresAcceptance: false }, files: [],
          totalBytes: 1234, variants: [{ name: modelFile, files: [], totalBytes: 1234 }], capabilities: ["text"],
        };
      },
    } as unknown as OrvletEngineSupervisor;
    const reviewRequest = hostOrvletEngineRequestSchema.parse({
      type: "orvlet-engine-request", requestId: crypto.randomUUID(), operation: "reviewModelUpgrade", model: id,
    });
    const reviewed = await answerOrvletEngineRequest(supervisor, reviewRequest);
    assert.equal(reviewed.ok, true, reviewed.error);
    const reply = hostOrvletEngineResultSchema.parse({ type: "orvlet-engine-result", requestId: reviewRequest.requestId, ...reviewed });
    assert.equal(reply.upgradeReview?.installed.modelId, id);
    assert.equal(reply.upgradeReview?.installed.variant, modelFile);
    assert.equal(reply.upgradeReview?.installed.source, "modelscope");
    assert.match(reply.upgradeReview?.unavailableReason ?? "", /projector/);
    assert.deepEqual(calls, [{ method: "modelDetails", input: { source: "modelscope", repository: "owner/tiny", format: "gguf" } }]);

    await writeFile(manifestPath, JSON.stringify({ ...manifest, revision: "c".repeat(40) }));
    const upgrade = await answerOrvletEngineRequest(supervisor, hostOrvletEngineRequestSchema.parse({
      ...reviewRequest, operation: "upgradeModel", model: folder, reviewedModelId: id,
      repository: "owner/tiny", source: "modelscope", format: "gguf", installedRevision: from,
      revision: to, expectedRevision: to,
    }));
    assert.equal(upgrade.ok, false);
    assert.match(upgrade.error ?? "", /installed revision changed/);
    assert.equal(calls.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an unavailable engine skips the timer, reports a manual check and stays eligible later", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-disabled-2666-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let reason: string | null = "Disabled for this instance";
  let probes = 0;
  let calls = 0;
  const warnings: string[] = [];
  const supervisor = {
    unavailableReason: async () => { probes++; return reason; },
    listModels: async () => { calls++; return []; },
    library: async () => { throw new Error("unexpected library request"); },
  };
  const scheduler = createModelUpgradeScheduler({
    supervisor, dataRoot: root, runtimeVersion: "disabled-test", firstRunDelayMs: 1,
    log: { info: () => {}, warn: message => warnings.push(message) },
  });
  scheduler.scheduleFirstRun();
  await new Promise(resolve => setTimeout(resolve, 15));
  await scheduler.waitForIdle();
  assert.equal(probes, 1);
  assert.equal(calls, 0);
  assert.deepEqual(warnings, []);
  await assert.rejects(scheduler.checkNow(), /Disabled for this instance/);
  assert.equal(scheduler.status().checkedAt, 0);
  assert.equal(calls, 0);
  await assert.rejects(readFile(join(root, "model-upgrades.json")), { code: "ENOENT" });
  reason = null;
  assert.ok((await scheduler.checkNow()).checkedAt > 0);
  assert.equal(calls, 1);
});
