import { TEST_ACCELERATION_CATALOG as ACCELERATION_COMPONENT_CATALOG } from "./fixtures/acceleration-component-catalog-fixture.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  type AccelerationComponentCatalogEntry,
} from "../packages/shared/src/acceleration-components.ts";
import { createAccelerationComponentManager } from "../packages/desktop/src/main/accelerationComponents/accelerationComponentManager.ts";

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function fixtureCatalog(): {
  catalog: AccelerationComponentCatalogEntry[];
  payloads: Map<string, Uint8Array>;
} {
  const payloads = new Map<string, Uint8Array>();
  const catalog = ACCELERATION_COMPONENT_CATALOG.map((entry) => ({
    ...entry,
    releases: entry.releases.map((release) => {
      const content = JSON.stringify({
        component: entry.id,
        version: release.version,
        revision: release.revision,
        fixture: true,
      });
      const bytes = Buffer.from(content, "utf8");
      payloads.set(`${entry.id}:${release.revision}`, bytes);
      return {
        ...release,
        artifactSha256: sha256(content),
        sizeBytes: bytes.byteLength,
      };
    }),
  }));
  return { catalog, payloads };
}

test("full acceleration component lifecycle: consent persistence, install, corrupt-checksum rollback, update, select, rollback, health, and crash-safe removal", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "row3250-accel-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  const { catalog, payloads } = fixtureCatalog();
  const dflash2 = catalog.find((c) => c.id === "dflash2")!;
  const v1 = dflash2.releases[0]!;
  const v2 = dflash2.releases[1]!;

  let offline = false;
  let corruptNextFetch = false;
  let fetchCount = 0;
  let injectRemovalCrash = false;
  const installedModels = [
    { id: "mlx-community/Qwen3-8B-4bit", name: "Qwen3 8B", format: "mlx", kind: "chat", mtp: true },
    { id: "local/llama-gguf", name: "Llama GGUF", format: "gguf", kind: "chat", mtp: false },
  ];

  const makeManager = () =>
    createAccelerationComponentManager({
      root,
      catalog,
      platform: "darwin",
      arch: "arm64",
      logger: { info() {}, warn() {} },
      isOffline: () => offline,
      freeBytes: async () => 50 * 1024 ** 3,
      installedModels: async () => installedModels,
      applySelection: async () => {},
      loadedModelId: async () => "mlx-community/Qwen3-8B-4bit",
      fetchArtifact: async (entry, release) => {
        fetchCount++;
        if (corruptNextFetch) {
          return { payloadBytes: Buffer.from("corrupted-payload-bytes", "utf8") };
        }
        return { payloadBytes: payloads.get(`${entry.id}:${release.revision}`)! };
      },
      afterRemovalPendingWritten: async () => {
        if (injectRemovalCrash) {
          injectRemovalCrash = false;
          throw new Error("Simulated interruption after removalPending");
        }
      },
    });

  let manager = makeManager();
  t.after(() => manager.dispose());
  await manager.start();
  const initial = await manager.status();
  assert.equal(fetchCount, 0, "startup and status must never perform network fetches");
  assert.equal(initial.components.length, 5);

  // 1. Companion terms consent is required before install and rejects mismatched acceptanceKey.
  const initialDflash = initial.components.find((c) => c.id === "dflash2")!;
  assert.equal(initialDflash.consentAccepted, false);
  assert.equal(initialDflash.compatibility.state, "compatible-declared");
  await assert.rejects(
    () => manager.install({ componentId: "dflash2", revision: v1.revision }),
    /separate companion terms/u,
  );
  await assert.rejects(
    () =>
      manager.recordConsent({
        componentId: "dflash2",
        acceptanceKey: "0".repeat(64),
        accepted: true,
      }),
    /acceptance key does not match/u,
  );

  // Persist consent and verify it survives manager restart.
  const consented = await manager.recordConsent({
    componentId: "dflash2",
    acceptanceKey: dflash2.companionTerms!.acceptanceKey,
    accepted: true,
  });
  assert.equal(consented.components.find((c) => c.id === "dflash2")!.consentAccepted, true);
  await manager.dispose();

  manager = makeManager();
  await manager.start();
  assert.equal(
    (await manager.status()).components.find((c) => c.id === "dflash2")!.consentAccepted,
    true,
  );

  // 2. Offline blocks preview & install cleanly.
  offline = true;
  const offlinePreview = await manager.preview({ componentId: "dflash2", revision: v1.revision });
  assert.ok(offlinePreview.blockers.some((b) => /Work offline/u.test(b)));
  await assert.rejects(
    () => manager.install({ componentId: "dflash2", revision: v1.revision }),
    /Work offline/u,
  );
  offline = false;

  // 3. Install v1 cleanly and verify SHA-256 on disk.
  const installedV1 = await manager.install({ componentId: "dflash2", revision: v1.revision });
  const dflashV1 = installedV1.components.find((c) => c.id === "dflash2")!;
  assert.equal(dflashV1.current?.version, v1.version);
  assert.equal(dflashV1.health.state, "healthy");
  assert.equal(dflashV1.updateAvailable?.version, v2.version);

  // 4. Corrupt checksum during update v1 -> v2 MUST roll back staging atomically and keep v1 intact!
  corruptNextFetch = true;
  await assert.rejects(
    () => manager.install({ componentId: "dflash2", revision: v2.revision }),
    /Checksum verification failed/u,
  );
  corruptNextFetch = false;
  const afterCorrupt = (await manager.status()).components.find((c) => c.id === "dflash2")!;
  assert.equal(afterCorrupt.current?.revision, v1.revision, "v1 current must stay intact");
  assert.equal(afterCorrupt.previous, undefined, "corrupt build must never become previous");
  const stagingExists = await stat(join(root, "dflash2", v2.revision)).catch(() => null);
  assert.equal(stagingExists, null, "corrupt staging directory must be cleaned up");

  // 5. Valid update v1 -> v2 keeps v1 in previous.
  const updatedV2 = await manager.install({ componentId: "dflash2", revision: v2.revision });
  const dflashV2 = updatedV2.components.find((c) => c.id === "dflash2")!;
  assert.equal(dflashV2.current?.revision, v2.revision);
  assert.equal(dflashV2.previous?.revision, v1.revision);

  // 6. Select component with compatible target model; reject incompatible GGUF target.
  await assert.rejects(
    () => manager.select({ componentId: "dflash2", selected: true, targetModelId: "local/llama-gguf" }),
    /not declared compatible/u,
  );
  const selected = await manager.select({
    componentId: "dflash2",
    selected: true,
    targetModelId: "mlx-community/Qwen3-8B-4bit",
  });
  assert.equal(selected.components.find((c) => c.id === "dflash2")!.selected, true);

  // 7. Local rollback v2 -> v1 works offline with zero fetches.
  offline = true;
  const fetchesBeforeRollback = fetchCount;
  const rolledBack = await manager.rollback({ componentId: "dflash2" });
  assert.equal(fetchCount, fetchesBeforeRollback, "rollback must be purely local");
  const dflashRolled = rolledBack.components.find((c) => c.id === "dflash2")!;
  assert.equal(dflashRolled.current?.revision, v1.revision);
  assert.equal(dflashRolled.previous?.revision, v2.revision);
  offline = false;

  // 8. Health inspection catches on-disk tampering.
  const manifestPath = dflashRolled.current!.manifestPath;
  const validContent = payloads.get(`dflash2:${v1.revision}`)!;
  await writeFile(manifestPath, "tampered-file-on-disk");
  const tamperedHealth = await manager.inspectHealth({ componentId: "dflash2" });
  assert.equal(tamperedHealth.state, "corrupted");
  assert.equal(tamperedHealth.sha256Verified, false);
  await writeFile(manifestPath, validContent);
  const restoredHealth = await manager.inspectHealth({ componentId: "dflash2" });
  assert.equal(restoredHealth.state, "healthy");

  // 9. Interrupted removal sets removalPending and blocks install/select until retry completes.
  injectRemovalCrash = true;
  await assert.rejects(() => manager.remove({ componentId: "dflash2" }), /Simulated interruption/u);
  const pendingState = (await manager.status()).components.find((c) => c.id === "dflash2")!;
  assert.equal(pendingState.removalPending, true);
  assert.equal(pendingState.selected, false);
  await assert.rejects(
    () => manager.select({ componentId: "dflash2", selected: true }),
    /Finish removing/u,
  );

  // Retry removal succeeds cleanly and preserves companion consent receipt.
  const removed = await manager.remove({ componentId: "dflash2" });
  const afterRemove = removed.components.find((c) => c.id === "dflash2")!;
  assert.equal(afterRemove.current, undefined);
  assert.equal(afterRemove.previous, undefined);
  assert.equal(afterRemove.removalPending, undefined);
  assert.equal(afterRemove.consentAccepted, true, "companion consent receipt is retained across removal");
  const remainingEntries = await readdir(join(root, "dflash2"));
  assert.deepEqual(remainingEntries, ["install.json"]);

  // 10. Built-in Hybrid ANE+GPU and embedded Native MTP can be selected but cannot be removed.
  const selectedHybrid = await manager.select({ componentId: "hybrid-ane-gpu", selected: true });
  assert.equal(selectedHybrid.components.find((c) => c.id === "hybrid-ane-gpu")!.selected, true);
  await assert.rejects(() => manager.remove({ componentId: "hybrid-ane-gpu" }), /cannot be removed/u);
  await assert.rejects(() => manager.remove({ componentId: "native-mtp" }), /cannot be removed/u);
});

test("channel selection persists and unsupported platforms refuse installation", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "row3250-platform-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { catalog } = fixtureCatalog();

  const manager = createAccelerationComponentManager({
    root,
    catalog,
    platform: "linux",
    arch: "x64",
    logger: { info() {}, warn() {} },
  });
  t.after(() => manager.dispose());
  await manager.start();

  const preview = await manager.preview({ componentId: "gemma4-assistant" });
  assert.ok(preview.blockers.some((b) => /not supported on linux-x64/u.test(b)));

  const switched = await manager.setChannel({ componentId: "dflash2", channel: "preview" });
  assert.equal(switched.components.find((c) => c.id === "dflash2")!.channel, "preview");
  await assert.rejects(() => manager.select({ componentId: "hybrid-ane-gpu", selected: true }), /not supported on linux-x64/u);
});

for (const componentId of ["dflash2", "gemma4-assistant", "dspark"] as const) {
  test(`${componentId}: exact bytes, update and rollback, restart and bounded removal`, async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "row3250-matrix-")));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { catalog, payloads } = fixtureCatalog();
    const entry = catalog.find((item) => item.id === componentId)!;
    const [first, second] = entry.releases;
    assert.ok(first && second && entry.companionTerms);
    let attempt = 0;
    const dependencies = {
      root, catalog, platform: "darwin", arch: "arm64", logger: { info() {}, warn() {} },
      fetchArtifact: async (_entry: AccelerationComponentCatalogEntry, release: typeof first) => {
        attempt++;
        const payloadBytes = payloads.get(`${componentId}:${release.revision}`)!;
        if (attempt === 2) return { payloadBytes, extraFiles: { "user.gguf": Buffer.from("unpinned") } };
        return { payloadBytes };
      },
    };
    const manager = createAccelerationComponentManager(dependencies);
    t.after(() => manager.dispose());
    const state = (status: Awaited<ReturnType<typeof manager.status>>) =>
      status.components.find((component) => component.id === componentId)!;
    const install = (revision: string) => manager.install({
      componentId, revision, acceptConsentKey: entry.companionTerms!.acceptanceKey,
    });
    const command = { componentId };
    await assert.rejects(manager.preview({ componentId, channel: "nightly" }), /No reviewed nightly release/u);
    const initial = state(await install(first.revision)).current!;
    assert.equal((await manager.inspectHealth(command)).sha256Verified, true);
    await assert.rejects(install(second.revision), /unpinned extra files/u);
    assert.deepEqual(state(await manager.status()).current, initial);
    const updated = state(await install(second.revision)).current!;
    assert.equal(updated.revision, second.revision);
    assert.deepEqual(state(await manager.rollback(command)).current, initial);

    const restarted = createAccelerationComponentManager(dependencies);
    t.after(() => restarted.dispose());
    assert.equal(state(await restarted.status()).health.state, "unverified");
    assert.equal((await restarted.inspectHealth(command)).sha256Verified, true);
    const unrelated = join(initial.installPath, "user-model.gguf");
    await writeFile(unrelated, "preserve");
    await assert.rejects(restarted.remove(command), /unrecognized files/u);
    assert.equal(await readFile(unrelated, "utf8"), "preserve");
    await rm(unrelated);
    assert.equal(state(await restarted.remove(command)).current, undefined);
    await assert.rejects(stat(initial.installPath), { code: "ENOENT" });
    await assert.rejects(stat(updated.installPath), { code: "ENOENT" });
    assert.equal(attempt, 3);
  });
}

test("production family discovery never requests an artifact, accepts placeholder consent, or selects a runtime", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "row3250-production-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manager = createAccelerationComponentManager({
    root, platform: "darwin", arch: "arm64", logger: { info() {}, warn() {} },
    fetchArtifact: async () => { assert.fail("Discovery must not fetch artifacts"); },
  });
  t.after(() => manager.dispose());
  await manager.start();
  const status = await manager.status();
  assert.equal(status.components.length, 6);
  for (const component of status.components) {
    assert.equal(component.selectionAvailable, false);
    assert.equal(component.compatibility.runtimeVerified, false);
    await assert.rejects(manager.install({ componentId: component.id }), /No reviewed stable release/u);
    await assert.rejects(manager.recordConsent({ componentId: component.id, accepted: true, acceptanceKey: "a".repeat(64) }), /acceptance key/u);
    await assert.rejects(manager.select({ componentId: component.id, selected: true }));
  }
});
