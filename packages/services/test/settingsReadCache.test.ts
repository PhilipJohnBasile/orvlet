// specs/settings-structure.md, "Read cache": unchanged settings are not read again, any change is.
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSettingService } from "../src/setting/settingService.js";
import { createSettingsReadCache, fileStamp, managedPolicySourcePaths } from "../src/setting/settingsReadCache.js";

const stored = {
  recentProjects: ["/work/alpha"],
  messageStreamShowReasoningMigrationInitialized: true,
  askUserQuestionAutoResolutionEnabled: true,
  memoryEnabled: false,
};

async function withScratchHome(t: test.TestContext, content: string | undefined) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-settings-cache-"));
  const previous = process.env.ORVLET_DESKTOP_HOME_DIR;
  process.env.ORVLET_DESKTOP_HOME_DIR = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.ORVLET_DESKTOP_HOME_DIR;
    else process.env.ORVLET_DESKTOP_HOME_DIR = previous;
    await rm(home, { recursive: true, force: true });
  });
  const dir = join(home, ".orvlet", "v2");
  await mkdir(dir, { recursive: true });
  const file = join(dir, "setting.json");
  if (content !== undefined) await writeFile(file, content);
  return { file, dir };
}

/** Counts reads of the settings file through the shared fs/promises binding. */
function countSettingsFileReads(t: test.TestContext, file: string): { count: number } {
  const counter = { count: 0 };
  const original = fs.promises.readFile;
  fs.promises.readFile = (async (...args: Parameters<typeof original>) => {
    if (String(args[0]) === file) counter.count += 1;
    return original(...args);
  }) as typeof original;
  syncBuiltinESMExports();
  t.after(() => {
    fs.promises.readFile = original;
    syncBuiltinESMExports();
  });
  return counter;
}

test("repeated get() calls with an unchanged file read and parse it once", async (t) => {
  const { file } = await withScratchHome(t, JSON.stringify(stored));
  const reads = countSettingsFileReads(t, file);
  const service = createSettingService();
  const first = await service.get();
  const second = await service.get();
  const third = await service.get();
  assert.equal(reads.count, 1);
  assert.deepEqual(second, first);
  assert.deepEqual(third, first);
  assert.deepEqual(first.recentProjects, ["/work/alpha"]);
});

test("a write by another process is visible on the next get()", async (t) => {
  const { file, dir } = await withScratchHome(t, JSON.stringify(stored));
  const service = createSettingService();
  assert.equal((await service.get()).memoryEnabled, false);

  // In place, as an editor would save it (same inode, new size).
  await writeFile(file, JSON.stringify({ ...stored, memoryEnabled: true, recentProjects: ["/work/beta", "/x"] }));
  const afterEdit = await service.get();
  assert.equal(afterEdit.memoryEnabled, true);
  assert.deepEqual(afterEdit.recentProjects, ["/work/beta", "/x"]);

  // Atomic replace with the same size, as another Orvlet process writes it (new inode).
  const temp = join(dir, "setting.json.other-process.tmp");
  await writeFile(temp, JSON.stringify({ ...stored, memoryEnabled: false, recentProjects: ["/work/gamm", "/x"] }));
  await rename(temp, file);
  const afterReplace = await service.get();
  assert.equal(afterReplace.memoryEnabled, false);
  assert.deepEqual(afterReplace.recentProjects, ["/work/gamm", "/x"]);

  // Removed: defaults.
  await rm(file);
  assert.deepEqual((await service.get()).recentProjects ?? [], []);
});

test("this service's own update is visible on the next get()", async (t) => {
  const { file } = await withScratchHome(t, JSON.stringify(stored));
  const service = createSettingService();
  assert.equal((await service.get()).memoryEnabled, false);
  await service.update({ memoryEnabled: true });
  assert.equal((await service.get()).memoryEnabled, true);
  assert.equal(JSON.parse(await readFile(file, "utf-8")).memoryEnabled, true);
});

test("changing a returned object has no effect on the next read", async (t) => {
  await withScratchHome(t, JSON.stringify(stored));
  const service = createSettingService();
  const first = await service.get();
  first.recentProjects?.push("/mutated");
  (first as { memoryEnabled?: boolean }).memoryEnabled = true;
  const second = await service.get();
  assert.deepEqual(second.recentProjects, ["/work/alpha"]);
  assert.equal(second.memoryEnabled, false);
});

test("an unreadable file is never cached, so every status check reads it again", async (t) => {
  const { file } = await withScratchHome(t, "[]");
  const reads = countSettingsFileReads(t, file);
  const service = createSettingService();
  assert.equal((await service.getSettingsFileStatus!()).unreadable, true);
  assert.equal((await service.getSettingsFileStatus!()).unreadable, true);
  assert.equal(reads.count, 2);
  assert.equal(await readFile(file, "utf-8"), "[]", "the unreadable file is left unchanged");
  await writeFile(file, JSON.stringify(stored));
  assert.equal((await service.getSettingsFileStatus!()).unreadable, false);
});

test("a data folder change is refused before anything is copied while the file is unreadable", async (t) => {
  const { file } = await withScratchHome(t, "[]");
  const target = await mkdtemp(join(tmpdir(), "orvlet-settings-cache-target-"));
  t.after(() => rm(target, { recursive: true, force: true }));
  await assert.rejects(createSettingService().updateDataBaseDir(target), { name: "UnreadableSettingsFileError" });
  assert.deepEqual(await fs.promises.readdir(target), []);
  assert.equal(await readFile(file, "utf-8"), "[]");
});

test("the cache helpers: file identity, policy sources and invalidation during a read", async (t) => {
  const { file } = await withScratchHome(t, "{}");
  assert.equal(await fileStamp(join(file, "nested")), "missing");
  const before = await fileStamp(file);
  await writeFile(file, '{"a":1}');
  assert.notEqual(await fileStamp(file), before);
  assert.equal(managedPolicySourcePaths("win32"), undefined);
  assert.ok(Array.isArray(managedPolicySourcePaths("darwin")));

  const cache = createSettingsReadCache<{ n: number }, never>();
  let reads = 0;
  const read = async () => {
    reads += 1;
    if (reads === 1) cache.invalidate();
    return { n: reads };
  };
  await cache.readUserFile(file, read, () => true);
  await cache.readUserFile(file, read, () => true);
  assert.equal(reads, 2, "a read overtaken by an invalidation does not fill the cache");
  await cache.readUserFile(file, read, () => true);
  assert.equal(reads, 2);
});
