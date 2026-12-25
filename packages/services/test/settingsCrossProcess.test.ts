// Every window's Local Host and the main process have their own setting service over the same file.
// A patch from one must not drop a concurrent patch from another.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSettingService } from "../src/setting/settingService.js";

test("concurrent updates from separate setting services keep every patch", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-settings-cross-"));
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
  await writeFile(
    file,
    JSON.stringify({
      messageStreamShowReasoningMigrationInitialized: true,
      askUserQuestionAutoResolutionEnabled: false,
    }),
  );

  const windowA = createSettingService();
  const windowB = createSettingService();
  const main = createSettingService();
  await Promise.all([
    windowA.update({ memoryEnabled: true }),
    windowB.update({ computerUseEnabled: true }),
    main.update({ quickEntryEnabled: true }),
  ]);

  const written = JSON.parse(await readFile(file, "utf-8"));
  assert.equal(written.memoryEnabled, true);
  assert.equal(written.computerUseEnabled, true);
  assert.equal(written.quickEntryEnabled, true);
});
