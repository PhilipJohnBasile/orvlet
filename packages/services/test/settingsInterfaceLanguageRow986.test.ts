// Row 986: the interface language setting round-trips through the real on-disk settings service.
// Legacy language values normalize to English without resetting other user data, malformed input is
// refused on write, and a fresh service instance (cold restart) reads the same state back.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSettingService } from "../src/setting/settingService.js";

async function scratch(t: test.TestContext, stored?: unknown): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "orvlet-lang-986-"));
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
  if (stored !== undefined) await writeFile(file, JSON.stringify(stored));
  return file;
}

const userData = {
  recentProjects: ["/work/alpha", "/work/beta"],
  dataBaseDir: "/Volumes/Data",
  personalization: { aboutYou: "Prefers short answers." },
  closeToTrayOnWindowsMigrationInitialized: true,
  messageStreamShowReasoningMigrationInitialized: true,
};

for (const preference of ["zh-CN", "system", "en-US"]) {
  test(`legacy language preference ${preference} loads as English, survives a save and a cold restart`, async (t) => {
    const file = await scratch(t, { ...userData, locale: "zh-CN", localePreference: preference });
    const first = createSettingService();
    const read = await first.get();
    assert.equal(read.locale, "en-US");
    assert.equal(read.localePreference, "en-US");
    assert.deepEqual(read.recentProjects, userData.recentProjects);
    assert.equal(read.dataBaseDir, userData.dataBaseDir);
    assert.equal(read.personalization?.aboutYou, "Prefers short answers.");

    await first.update({ memoryEnabled: true });
    const written = JSON.parse(await readFile(file, "utf-8"));
    assert.equal(written.locale, "en-US");
    assert.equal(written.localePreference, "en-US");
    assert.equal(written.memoryEnabled, true);
    assert.deepEqual(written.recentProjects, userData.recentProjects);
    assert.deepEqual(written.personalization, userData.personalization);

    const restarted = await createSettingService().get();
    assert.equal(restarted.locale, "en-US");
    assert.equal(restarted.localePreference, "en-US");
    assert.equal(restarted.memoryEnabled, true);
    assert.deepEqual(restarted.recentProjects, userData.recentProjects);
    assert.equal(restarted.personalization?.aboutYou, "Prefers short answers.");
  });
}

test("a locale-only legacy file migrates to an explicit English preference", async (t) => {
  const file = await scratch(t, { ...userData, locale: "zh-CN" });
  const read = await createSettingService().get();
  assert.equal(read.locale, "en-US");
  assert.equal(read.localePreference, "en-US");
  assert.deepEqual(read.recentProjects, userData.recentProjects);
  await createSettingService().update({ memoryEnabled: false });
  assert.deepEqual(JSON.parse(await readFile(file, "utf-8")).recentProjects, userData.recentProjects);
});

test("malformed language input is refused on write and malformed stored values do not reset other data", async (t) => {
  const file = await scratch(t, { ...userData, locale: "klingon", localePreference: 42 });
  const service = createSettingService();
  const read = await service.get();
  assert.equal(read.locale, "en-US");
  assert.equal(read.localePreference, "en-US");
  assert.deepEqual(read.recentProjects, userData.recentProjects);
  assert.equal(read.dataBaseDir, userData.dataBaseDir);

  await assert.rejects(service.update({ locale: "klingon" } as never));
  await assert.rejects(service.update({ localePreference: 42 } as never));
  const after = JSON.parse(await readFile(file, "utf-8"));
  assert.deepEqual(after.recentProjects, userData.recentProjects);
  assert.deepEqual(after.personalization, userData.personalization);
  assert.equal(after.dataBaseDir, userData.dataBaseDir);
});
