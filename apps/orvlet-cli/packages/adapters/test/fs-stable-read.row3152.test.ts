import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeFileSystemAdapter } from "../src/fs/index.ts";

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-stable-read-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "owned");
  await mkdir(directory);
  const path = join(directory, "attachment.bin");
  await writeFile(path, "original");
  return { root, directory, path };
}

test("stable read rejects a symlinked legacy leaf through the production adapter", async (t) => {
  const f = await fixture(t);
  const secret = join(f.root, "unrelated.bin");
  await writeFile(secret, "unrelated");
  await rename(f.path, f.path + ".original");
  await symlink(secret, f.path);
  await assert.rejects(new NodeFileSystemAdapter().readBinaryFile({
    path: f.path, maxBytes: 32, requireStableIdentity: true,
  }));
  assert.equal(await readFile(secret, "utf8"), "unrelated");
});

test("stable read certifies unchanged regular bytes and keeps generic reads compatible", async (t) => {
  const f = await fixture(t);
  const fs = new NodeFileSystemAdapter();
  const read = await fs.readBinaryFile({ path: f.path, maxBytes: 32, requireStableIdentity: true });
  assert.equal(Buffer.from(read.content).toString(), "original");
  assert.equal(read.stableIdentityVerified, true);
  assert.equal(read.sizeBytes, 8);
  assert.equal(Buffer.from((await fs.readBinaryFile({ path: f.path })).content).toString(), "original");
  await assert.rejects(fs.readBinaryFile({ path: f.path, maxBytes: 4, requireStableIdentity: true }));
});

for (const transition of ["replace-before-open", "replace-after-open", "mutate-after-open", "replace-parent"] as const) {
  test(`stable read refuses physical ${transition}`, async (t) => {
    const f = await fixture(t);
    const { readStableFileFromNode } = await import("../src/fs/stable-file-read.ts");
    const change = async () => {
      if (transition === "replace-parent") {
        await rename(f.directory, f.directory + ".old");
        await mkdir(f.directory);
        await writeFile(f.path, "replaced");
      } else if (transition === "mutate-after-open") {
        await writeFile(f.path, "changed!");
      } else {
        await rename(f.path, f.path + ".old");
        await writeFile(f.path, "replaced");
      }
    };
    await assert.rejects(readStableFileFromNode(f.path, 32,
      transition === "replace-before-open" ? { beforeOpen: change } : { beforeRead: change }));
  });
}
