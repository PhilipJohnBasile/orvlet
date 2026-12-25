// readMediaPreview's workspace confinement (specs/intelligent-answers.md, "Image boards with combined
// filters"): answer images are read only when their real path is inside the workspace.
// Run with: pnpm exec tsx --test packages/services/test/fileMediaPreviewConfinement.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFileService } from "../src/file/fileService.js";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

test("a confined media preview reads workspace images and refuses traversal, absolute, home and symlink escapes", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-media-confine-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const workspace = join(base, "workspace");
  const outside = join(base, "private");
  await mkdir(join(workspace, "images"), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(workspace, "images", "knit.png"), PNG);
  await writeFile(join(outside, "secret.png"), PNG);
  await symlink(join(outside, "secret.png"), join(workspace, "images", "escape.png"));
  await symlink(outside, join(workspace, "linked-dir"));
  await symlink(join(workspace, "images", "knit.png"), join(workspace, "alias.png"));

  const service = createFileService();
  t.after(() => service.disposeAll());
  const read = (path: string) => service.readMediaPreview({ path, withinRoot: workspace });

  const inside = await read(join(workspace, "images", "knit.png"));
  assert.equal(inside.dataBase64, PNG.toString("base64"), "a workspace image still renders");
  assert.equal((await read(join(workspace, "alias.png"))).totalBytes, PNG.length, "a symlink that stays inside is allowed");

  const refused = [
    join(workspace, "..", "private", "secret.png"), // traversal
    join(outside, "secret.png"), // absolute
    join(workspace, "images", "escape.png"), // symlinked file escaping the root
    join(workspace, "linked-dir", "secret.png"), // symlinked folder escaping the root
    join(base, "workspace-sibling.png"), // a missing file next to the root
  ];
  for (const path of refused) await assert.rejects(read(path), /outside the workspace|ENOENT/u, path);
  await assert.rejects(service.readMediaPreview({ path: join(workspace, "images", "knit.png"), withinRoot: " " }), /No workspace root/u);

  // Without withinRoot (a file the user opened) the read is unchanged.
  assert.equal((await service.readMediaPreview({ path: join(outside, "secret.png") })).totalBytes, PNG.length);
});
