import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import test from "node:test";
import { join } from "node:path";
import { createEncryptedModelVaults } from "../packages/desktop/src/main/encryptedModelVaults.ts";
import { createVaultHelper, runVaultHelper } from "../packages/desktop/src/main/encryptedModelVaultNative.ts";

// End to end with the real test-kit helper: real Secure Enclave keys (without user presence, so no
// prompt), real AES-256 APFS sparsebundles through diskutil. Set ORVLET_MODEL_VAULT_TESTKIT to the
// built `orvlet-model-vault-testkit` (swift build --product orvlet-model-vault-testkit).
const testkit = process.env.ORVLET_MODEL_VAULT_TESTKIT;
const run = promisify(execFile);

async function bundleContains(directory: string, needle: Buffer): Promise<boolean> {
  for (const entry of await readdir(directory, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    if ((await readFile(join(entry.parentPath, entry.name))).includes(needle)) return true;
  }
  return false;
}

test("test-kit helper: create, quit, restart locked, deny, unlock, lock with real disk images", {
  skip: process.platform !== "darwin" || !testkit ? "set ORVLET_MODEL_VAULT_TESTKIT on macOS" : false,
  timeout: 300_000,
}, async (t) => {
  const root = await realpath(await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "ovtk-")));
  const parent = join(root, "selected");
  await run("/bin/mkdir", ["-p", parent]);
  const images: string[] = [];
  t.after(async () => {
    // Never leave an attachment or a stray mount behind, whatever failed.
    for (const imagePath of images) {
      await runVaultHelper(testkit!, { op: "detach", imagePath }, 120_000).catch(() => undefined);
    }
    await rm(root, { recursive: true, force: true });
  });
  const helper = createVaultHelper(testkit!);
  const stops: string[] = [];
  const manager = () =>
    createEncryptedModelVaults({
      metadataPath: join(root, "user", "model-vaults", "vaults.json"),
      mountRoot: join(root, "user", "model-vaults", "mounts"),
      helper,
    });

  const availability = await helper.availability();
  assert.equal(typeof availability.secureEnclave, "boolean");

  const first = manager();
  const created = await first.create(parent);
  images.push(created.imagePath);
  assert.equal(created.state, "mounted");
  assert.ok(!created.mountPath!.startsWith("/Volumes/"), "attached privately, not under /Volumes");
  const marker = `ORVLET-VAULT-E2E-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  await writeFile(join(created.mountPath!, "adapter.safetensors"), `${marker}\n`.repeat(4000));
  const envelope = JSON.parse(await readFile(join(root, "user", "model-vaults", `${created.id}.envelope.json`), "utf8")) as Record<string, unknown>;
  assert.equal(envelope.format, "orvlet-model-vault-envelope-1");
  assert.equal(JSON.stringify(envelope).includes(marker), false);

  await first.shutdown(async () => {
    stops.push("engine");
  });
  assert.deepEqual(stops, ["engine"]);
  const attached = await runVaultHelper(testkit!, { op: "attached", imagePath: created.imagePath }, 60_000);
  assert.deepEqual(attached.devices, []);
  const encrypted = await runVaultHelper(testkit!, { op: "isEncrypted", imagePath: created.imagePath }, 60_000);
  assert.equal(encrypted.encrypted, true);
  assert.equal(await bundleContains(created.imagePath, Buffer.from(marker)), false, "no plaintext in the image bands");
  const { stdout: mounts } = await run("/sbin/mount", []);
  assert.equal(mounts.includes(created.mountPath!), false);

  // Restart: locked; a cancelled sheet leaves it locked.
  const second = manager();
  assert.equal((await second.list())[0]?.state, "locked");
  process.env.ORVLET_MODEL_VAULT_TESTKIT_AUTH = "deny";
  try {
    await assert.rejects(second.unlock(created.id), /Authentication was cancelled/u);
  } finally {
    delete process.env.ORVLET_MODEL_VAULT_TESTKIT_AUTH;
  }
  assert.deepEqual(await second.folders(), []);
  const unlocked = await second.unlock(created.id);
  assert.equal(unlocked.state, "mounted");
  assert.equal((await readFile(join(unlocked.mountPath!, "adapter.safetensors"), "utf8")).startsWith(marker), true);
  assert.deepEqual(await second.folders(), [{ id: `vault-${created.id}`, path: unlocked.mountPath }]);

  const locked = await second.lock(created.id, async () => {
    stops.push("engine");
  });
  assert.equal(locked.state, "locked");
  assert.deepEqual(await second.folders(), []);
  assert.equal((await stat(created.imagePath)).isDirectory(), true);
  const { stdout: after } = await run("/sbin/mount", []);
  assert.equal(after.includes(created.mountPath!), false);
});
