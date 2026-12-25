// Usage view settings retain legacy mappings and unrelated data through the real settings service.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSettingService } from "../src/setting/settingService.js";

test("legacy usage settings survive read and exact identity correction without resetting other data", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-usage-settings-"));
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
  const legacy = { filter: { mode: "hide", entries: ["p2/hidden"] }, map: { source: "duplicate" } };
  const stored = JSON.stringify({ recentProjects: ["/synthetic/project"], futureSetting: { keep: true },
    personalization: { aboutYou: "Retain this." }, usageModelView: legacy });
  await writeFile(file, stored);
  const service = createSettingService();
  const read = await service.get();
  assert.deepEqual(read.usageModelView, { ...legacy, exactMappings: [] });
  // The existing settings service can initialize unrelated defaults on first read. The legacy
  // usage meaning and every supplied user value must survive that normal initialization.
  const initialized = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(initialized.usageModelView.map, legacy.map);
  assert.deepEqual(initialized.usageModelView.filter, legacy.filter);
  assert.deepEqual(initialized.futureSetting, { keep: true });
  assert.deepEqual(initialized.recentProjects, ["/synthetic/project"]);
  const exactMappings = [{ source: { providerId: "p0", modelId: "source" }, target: { providerId: "p1", modelId: "duplicate" } }];
  await service.update({ usageModelView: { ...read.usageModelView!, exactMappings } });
  const written = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(written.usageModelView, { ...legacy, exactMappings });
  assert.deepEqual(written.recentProjects, ["/synthetic/project"]);
  assert.deepEqual(written.futureSetting, { keep: true });
  assert.deepEqual(written.personalization, { aboutYou: "Retain this." });
  assert.deepEqual((await createSettingService().get()).usageModelView, { ...legacy, exactMappings });
});
