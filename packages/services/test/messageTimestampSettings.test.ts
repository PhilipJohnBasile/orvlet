import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { normalizeAppearancePreferences } from "@orvlet/shared/appearance-preferences";
import { createSettingService } from "../src/setting/settingService.js";

test("message time preference persists across service recreation without resetting other fields", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-message-time-"));
  const previous = process.env.ORVLET_DESKTOP_HOME_DIR;
  process.env.ORVLET_DESKTOP_HOME_DIR = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.ORVLET_DESKTOP_HOME_DIR;
    else process.env.ORVLET_DESKTOP_HOME_DIR = previous;
    await rm(home, { recursive: true, force: true });
  });
  const service = createSettingService();
  await service.update({ recentProjects: ["/preserved"], appearancePreferences: normalizeAppearancePreferences({ codeFont: "menlo", accent: "green" }) });
  for (const messageTimeFormat of ["12-hour", "24-hour", "system"] as const) {
    const current = await service.get();
    await service.update({ appearancePreferences: { ...normalizeAppearancePreferences(current.appearancePreferences), messageTimeFormat } });
    const restarted = await createSettingService().get();
    assert.equal(restarted.appearancePreferences?.messageTimeFormat, messageTimeFormat);
    assert.equal(restarted.appearancePreferences?.codeFont, "menlo");
    assert.equal(restarted.appearancePreferences?.accent, "green");
    assert.deepEqual(restarted.recentProjects, ["/preserved"]);
    const stored = JSON.parse(await readFile(join(home, ".orvlet", "v2", "setting.json"), "utf8"));
    assert.equal(stored.appearancePreferences.messageTimeFormat, messageTimeFormat);
  }
});
