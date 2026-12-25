import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  readBootstrapDataBaseDirFromDisk,
  resolveBootstrapSettingsFile,
} from "../packages/desktop/src/main/desktopDataBaseDirBootstrap.ts";
import {
  readBootstrapChromiumHardwareAccelerationEnabledFromDisk,
  resolveChromiumHardwareAccelerationSettingsFile,
} from "../packages/desktop/src/main/desktopChromiumHardwareAccelerationBootstrap.ts";
import { resolveDesktopSettingsFilePath } from "../packages/desktop/src/main/desktopSettingsPath.ts";

test("desktop home override contains early settings reads", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-desktop-home-"));
  const previousHome = process.env.ORVLET_DESKTOP_HOME_DIR;

  try {
    process.env.ORVLET_DESKTOP_HOME_DIR = home;
    const settingsFile = join(home, ".orvlet", "v2", "setting.json");
    await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
    await writeFile(
      settingsFile,
      JSON.stringify({
        dataBaseDir: join(home, "data"),
        desktopChromiumHardwareAccelerationEnabled: false,
      }),
    );

    assert.equal(resolveDesktopSettingsFilePath(), settingsFile);
    assert.equal(resolveBootstrapSettingsFile(), settingsFile);
    assert.equal(resolveChromiumHardwareAccelerationSettingsFile(), settingsFile);
    assert.equal(readBootstrapDataBaseDirFromDisk(), join(home, "data"));
    assert.equal(readBootstrapChromiumHardwareAccelerationEnabledFromDisk(), false);
  } finally {
    if (previousHome === undefined) delete process.env.ORVLET_DESKTOP_HOME_DIR;
    else process.env.ORVLET_DESKTOP_HOME_DIR = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});
