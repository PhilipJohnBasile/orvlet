import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import { join } from "node:path";
import {
  createEncryptedModelVaults,
  EncryptedModelVaultError,
  withVaultFolders,
  type VaultHelperPort,
} from "../packages/desktop/src/main/encryptedModelVaults.ts";
import { encryptedModelVaultHelperPath } from "../packages/desktop/src/main/encryptedModelVaultNative.ts";

// The manager with a fake helper. The real helper is covered by native/model-vault's Swift tests and
// by tests/encrypted-model-vaults-testkit.test.ts (real Secure Enclave and disk images, no prompt).
async function makeHarness(t: TestContext) {
  const root = await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "orvlet-vault-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const parent = join(root, "selected-folder");
  const metadataPath = join(root, "user-data", "model-vaults", "vaults.json");
  const mountRoot = join(root, "user-data", "model-vaults", "mounts");
  await mkdir(parent, { recursive: true });
  const actions: string[] = [];
  const attached = new Map<string, { device: string; mountPath: string }>();
  let deny = false;
  let failCreate = false;
  let refuseCreatedAnswer = false;
  let failDetach = false;
  let device = 40;
  const helper: VaultHelperPort = {
    async availability() {
      return { secureEnclave: true, authentication: "touchID" };
    },
    async create(request) {
      actions.push("helper:create");
      if (deny) throw new EncryptedModelVaultError("authentication_cancelled");
      if (failCreate) throw new EncryptedModelVaultError("image_create_failed");
      await writeFile(request.envelopePath, "{}", { mode: 0o600 });
      await mkdir(request.imagePath, { recursive: true });
      await mkdir(request.mountPoint, { recursive: true });
      const attachment = { device: `disk${device++}`, mountPath: request.mountPoint };
      attached.set(request.imagePath, attachment);
      // The image was made and attached, but Main refuses the helper's answer.
      if (refuseCreatedAnswer) throw new EncryptedModelVaultError("image_attach_failed");
      return attachment;
    },
    async unlock(request) {
      actions.push("helper:unlock");
      if (deny) throw new EncryptedModelVaultError("authentication_cancelled");
      await stat(request.envelopePath);
      await mkdir(request.mountPoint, { recursive: true });
      const attachment = { device: `disk${device++}`, mountPath: request.mountPoint };
      attached.set(request.imagePath, attachment);
      return attachment;
    },
    async rotate(request) {
      actions.push(`helper:rotate:${request.vaultId}`);
      if (deny) throw new EncryptedModelVaultError("authentication_cancelled");
      assert.equal(attached.has(request.imagePath), false);
      assert.ok(request.pendingEnvelopePath.endsWith(`${request.vaultId}.pending.json`));
      await stat(request.envelopePath);
    },
    async detach(imagePath) {
      const attachment = attached.get(imagePath);
      if (!attachment) return 0;
      if (failDetach) throw new EncryptedModelVaultError("image_attach_failed");
      actions.push(`helper:detach:${attachment.device}`);
      attached.delete(imagePath);
      await rm(attachment.mountPath, { recursive: true, force: true });
      return 1;
    },
  };
  let foldersChanged = 0;
  const createManager = () =>
    createEncryptedModelVaults({
      metadataPath,
      mountRoot,
      helper,
      platform: "darwin",
      onFoldersChanged: async () => {
        foldersChanged += 1;
      },
    });
  return {
    root,
    parent,
    metadataPath,
    actions,
    attached,
    createManager,
    foldersChanged: () => foldersChanged,
    setDeny(value: boolean) {
      deny = value;
    },
    setFailCreate(value: boolean) {
      failCreate = value;
    },
    setRefuseCreatedAnswer(value: boolean) {
      refuseCreatedAnswer = value;
    },
    setFailDetach(value: boolean) {
      failDetach = value;
    },
  };
}

test("rotation refuses a mounted vault, keeps it locked on refusal, and keeps library folders unchanged", async (t) => {
  const h = await makeHarness(t);
  const vaults = h.createManager();
  const created = await vaults.create(h.parent);
  await assert.rejects(vaults.rotate(created.id), { code: "image_still_attached" });
  assert.equal(h.actions.some((action) => action.includes("helper:rotate")), false);
  await vaults.lock(created.id, async () => {});
  h.setDeny(true);
  await assert.rejects(vaults.rotate(created.id), { code: "authentication_cancelled" });
  assert.equal((await vaults.list())[0]?.state, "locked");
  h.setDeny(false);
  const rotated = await vaults.rotate(created.id);
  assert.equal(rotated.state, "locked");
  assert.deepEqual(await vaults.folders(), []);
  assert.equal(h.foldersChanged(), 2);
});

test("create saves only ID, image path and time, and adds the mount as an engine library folder", async (t) => {
  const h = await makeHarness(t);
  const vaults = h.createManager();
  const created = await vaults.create(h.parent);

  assert.equal(created.state, "mounted");
  assert.ok(created.mountPath);
  assert.deepEqual(await vaults.folders(), [{ id: `vault-${created.id}`, path: created.mountPath }]);
  const metadata = JSON.parse(await readFile(h.metadataPath, "utf8")) as { vaults: Record<string, unknown>[] };
  assert.deepEqual(Object.keys(metadata.vaults[0] ?? {}).sort(), ["createdAt", "id", "imagePath"]);
  assert.equal(((await stat(h.metadataPath)).mode & 0o777).toString(8), "600");
  assert.equal(h.foldersChanged(), 1, "the engine is reconfigured after a vault mounts");
});

test("restart starts locked; denied authentication never mounts or exports a folder", async (t) => {
  const h = await makeHarness(t);
  const first = h.createManager();
  const created = await first.create(h.parent);
  await first.shutdown(async () => {});

  const next = h.createManager();
  assert.equal((await next.list())[0]?.state, "locked");
  h.setDeny(true);
  await assert.rejects(next.unlock(created.id), /Authentication was cancelled/u);
  assert.deepEqual(await next.folders(), []);
  assert.equal((await next.list())[0]?.state, "locked");
  assert.equal(h.attached.size, 0);

  h.setDeny(false);
  const unlocked = await next.unlock(created.id);
  assert.equal(unlocked.state, "mounted");
  assert.deepEqual(await next.folders(), [{ id: `vault-${created.id}`, path: unlocked.mountPath }]);
});

test("a crash-left attachment is ejected before unlock attaches again", async (t) => {
  const h = await makeHarness(t);
  const created = await h.createManager().create(h.parent);
  // The first manager "crashed": its image is still attached.
  const next = h.createManager();
  await next.unlock(created.id);
  assert.deepEqual(h.actions.slice(-2), ["helper:detach:disk40", "helper:unlock"]);
});

test("failed or denied creation registers nothing", async (t) => {
  const h = await makeHarness(t);
  const vaults = h.createManager();
  h.setFailCreate(true);
  await assert.rejects(vaults.create(h.parent), /could not be created/u);
  h.setFailCreate(false);
  h.setDeny(true);
  await assert.rejects(vaults.create(h.parent), /Authentication was cancelled/u);
  assert.deepEqual(await vaults.list(), []);
  assert.deepEqual(await vaults.folders(), []);
  await assert.rejects(stat(h.metadataPath), { code: "ENOENT" });
});

test("malformed paths are rejected before the helper runs", async (t) => {
  const h = await makeHarness(t);
  const vaults = h.createManager();
  await assert.rejects(vaults.create(`${h.parent}\n`), /could not be completed/u);
  await assert.rejects(vaults.create("relative/folder"), /could not be completed/u);
  assert.deepEqual(h.actions, []);
});

test("lock stops the engine before ejecting, then removes the library folder", async (t) => {
  const h = await makeHarness(t);
  const vaults = h.createManager();
  const created = await vaults.create(h.parent);
  const locked = await vaults.lock(created.id, async () => {
    h.actions.push("engine:stop");
  });
  assert.equal(locked.state, "locked");
  assert.deepEqual(h.actions.slice(-2), ["engine:stop", "helper:detach:disk40"]);
  assert.deepEqual(await vaults.folders(), []);
  assert.equal(h.foldersChanged(), 2);
  assert.equal((await stat(created.imagePath)).isDirectory(), true, "the image is kept");
});

test("an eject failure on lock keeps the vault unlocked and says why", async (t) => {
  const h = await makeHarness(t);
  const vaults = h.createManager();
  const created = await vaults.create(h.parent);
  h.setFailDetach(true);
  await assert.rejects(vaults.lock(created.id, async () => {}), /still in use/u);
  assert.equal((await vaults.list())[0]?.state, "mounted");
});

test("quit stops engine use before ejecting every mounted image and keeps the vault", async (t) => {
  const h = await makeHarness(t);
  const vaults = h.createManager();
  const created = await vaults.create(h.parent);
  await vaults.shutdown(async () => {
    h.actions.push("engine:stop");
  });
  assert.deepEqual(h.actions.slice(-2), ["engine:stop", "helper:detach:disk40"]);
  assert.equal(h.attached.size, 0);
  assert.equal((await stat(created.imagePath)).isDirectory(), true);
  await assert.rejects(vaults.unlock(created.id), /quitting/u, "no new unlock after quit starts");
});

test("an engine stop failure leaves a mounted vault alone instead of ejecting files in use", async (t) => {
  const h = await makeHarness(t);
  const vaults = h.createManager();
  const created = await vaults.create(h.parent);
  await assert.rejects(
    vaults.shutdown(async () => {
      throw new Error("engine still active");
    }),
    /could not stop/u,
  );
  assert.equal((await vaults.list())[0]?.state, "mounted");
  assert.deepEqual(await vaults.folders(), [{ id: `vault-${created.id}`, path: created.mountPath }]);
  assert.equal(h.actions.some((action) => action.startsWith("helper:detach:")), false);
});

test("bad stored metadata fails closed without replacing the original file", async (t) => {
  const h = await makeHarness(t);
  await mkdir(join(h.root, "user-data", "model-vaults"), { recursive: true });
  const original = "{broken user metadata";
  await writeFile(h.metadataPath, original);
  const vaults = h.createManager();
  await assert.rejects(vaults.list(), /metadata could not be read/u);
  assert.equal(await readFile(h.metadataPath, "utf8"), original);
  assert.deepEqual(h.actions, []);
});

test("vault folders follow the saved library folders within the engine limit", () => {
  const saved = Array.from({ length: 31 }, (_, index) => ({ id: `f${index}`, path: `/m/${index}` }));
  const vaults = [
    { id: "vault-a", path: "/v/a" },
    { id: "vault-b", path: "/v/b" },
  ];
  const merged = withVaultFolders(saved, vaults);
  assert.equal(merged.length, 32);
  assert.deepEqual(merged.at(-1), { id: "vault-a", path: "/v/a" });
  assert.deepEqual(withVaultFolders([], vaults), vaults);
});

test("only a source run honors the helper override; a packaged app always uses its own helper", () => {
  const source = { isPackaged: false, getAppPath: () => "/src/app" };
  assert.equal(encryptedModelVaultHelperPath(source, {}), "/src/app/resources/model-vault/orvlet-model-vault");
  assert.equal(encryptedModelVaultHelperPath(source, { ORVLET_MODEL_VAULT_HELPER: "/kit/orvlet-model-vault-testkit" }), "/kit/orvlet-model-vault-testkit");
  assert.equal(encryptedModelVaultHelperPath(source, { ORVLET_MODEL_VAULT_HELPER: "relative/kit" }), "/src/app/resources/model-vault/orvlet-model-vault");
  const packaged = { isPackaged: true, getAppPath: () => "/Applications/Orvlet.app/Contents/Resources/app.asar" };
  assert.equal(
    encryptedModelVaultHelperPath(packaged, { ORVLET_MODEL_VAULT_HELPER: "/kit/orvlet-model-vault-testkit" }, "/Applications/Orvlet.app/Contents/Resources"),
    "/Applications/Orvlet.app/Contents/Resources/model-vault/orvlet-model-vault",
  );
});

test("a refused create answer ejects and removes the new image and envelope", async (t) => {
  const h = await makeHarness(t);
  const vaults = h.createManager();
  h.setRefuseCreatedAnswer(true);
  await assert.rejects(vaults.create(h.parent), /could not be mounted/u);
  assert.equal(h.attached.size, 0, "ejected");
  assert.deepEqual(await readdir(h.parent), [], "no image left");
  assert.deepEqual((await readdir(join(h.root, "user-data", "model-vaults"))).filter((name) => name.endsWith(".json")), []);
  assert.deepEqual(await vaults.list(), []);
});
