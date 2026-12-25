// Run with: pnpm exec tsx --test packages/services/test/projectFoldersSettings.test.ts
// Multi-folder projects (specs/multi-folder-projects.md), Host side: folders are saved per project
// key, checked on this machine (exists, is a folder, allowed after links), refused without writing
// anything when one fails, and never matched between a remote identity and a local path.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSystemService } from "../src/system/systemService.js";

async function setup() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-project-folders-")));
  const home = join(base, "home");
  const primary = join(base, "code", "app");
  const lib = join(base, "code", "lib");
  for (const dir of [home, primary, lib, join(home, ".ssh")]) await mkdir(dir, { recursive: true });
  const settingsPath = join(home, ".orvlet", "cli", "project-folders.json");
  const service = createSystemService({ projectFoldersPath: settingsPath, projectFoldersHomeDir: home });
  return { base, home, primary, lib, settingsPath, service, cleanup: () => rm(base, { recursive: true, force: true }) };
}

test("folders are saved for the project key and read back with their status", async () => {
  const { primary, lib, settingsPath, service, cleanup } = await setup();
  try {
    const view = await service.setProjectFolders!({ workspacePath: primary, folders: [`${lib}/`] });
    assert.equal(view.key, primary);
    assert.deepEqual(view.folders, [{ path: lib }]);
    assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), { version: 1, projects: { [primary]: { folders: [lib] } } });
    const read = await service.getProjectFolders!({ workspacePath: primary });
    assert.deepEqual(read.folders, [{ path: lib }]);
    const cleared = await service.setProjectFolders!({ workspacePath: primary, folders: [] });
    assert.deepEqual(cleared.folders, []);
    assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")).projects, {});
  } finally {
    await cleanup();
  }
});

test("a missing folder, a file, home, a credential folder or a link to home is refused and nothing is written", async () => {
  const { base, home, primary, lib, settingsPath, service, cleanup } = await setup();
  try {
    await writeFile(join(base, "file.txt"), "x");
    await symlink(home, join(base, "code", "home-link"));
    for (const [folder, message] of [
      [join(base, "missing"), /does not exist/u],
      [join(base, "file.txt"), /not a folder/u],
      [home, /home folder/u],
      [join(home, ".ssh"), /credentials/u],
      [join(base, "code", "home-link"), /home folder/u],
      [join(base, "code"), /contains the project's main folder/u],
      ["relative", /absolute/u],
    ] as const) {
      await assert.rejects(service.setProjectFolders!({ workspacePath: primary, folders: [lib, folder] }), message, folder);
    }
    await assert.rejects(readFile(settingsPath, "utf8"), /ENOENT/u, "nothing was written");
  } finally {
    await cleanup();
  }
});

test("a remote identity and a local path with the same text are different projects", async () => {
  const { primary, lib, service, cleanup } = await setup();
  try {
    const identity = `remote:ssh:box:${primary}`;
    await service.setProjectFolders!({ workspacePath: primary, workspaceIdentity: identity, folders: [lib] });
    assert.deepEqual((await service.getProjectFolders!({ workspacePath: primary })).folders, []);
    assert.deepEqual(
      (await service.getProjectFolders!({ workspacePath: primary, workspaceIdentity: identity })).folders,
      [{ path: lib }],
    );
  } finally {
    await cleanup();
  }
});

test("an unreadable settings file is never replaced", async () => {
  const { primary, lib, settingsPath, service, cleanup } = await setup();
  try {
    await mkdir(join(settingsPath, ".."), { recursive: true });
    await writeFile(settingsPath, "{ broken");
    const view = await service.getProjectFolders!({ workspacePath: primary });
    assert.match(view.error ?? "", /not valid JSON/u);
    await assert.rejects(service.setProjectFolders!({ workspacePath: primary, folders: [lib] }), /Fix or remove/u);
    assert.equal(await readFile(settingsPath, "utf8"), "{ broken");
  } finally {
    await cleanup();
  }
});
