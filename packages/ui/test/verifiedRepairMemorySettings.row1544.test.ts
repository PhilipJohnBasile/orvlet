// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/verifiedRepairMemorySettings.row1544.test.ts
// Settings → Memory → Remember verified repairs (specs/verified-repair-memory.md): off while the
// setting is absent, and the switch writes `verifiedRepairMemoryEnabled` through the real settings
// service, which the Local Host's repair loops read before admitting or recalling a fix.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { act, createElement } from "react";
import { appSettingsPatchSchema } from "@orvlet/shared";
import { settingsHarness } from "./settingsUiHarness.js";

const SWITCH = "settings-verified-repair-memory-switch";

test("the setting is a boolean patch key", () => {
  assert.equal(appSettingsPatchSchema.shape.verifiedRepairMemoryEnabled.safeParse(true).success, true);
  assert.equal(appSettingsPatchSchema.shape.verifiedRepairMemoryEnabled.safeParse("on").success, false);
});

test("the switch is off by default and stores the user's opt-in", async () => {
  const env = await settingsHarness(async () => {
    const { VerifiedRepairMemorySettingsRow, TID_SETTINGS_VERIFIED_REPAIR_MEMORY_SWITCH } = await import("../src/settings/VerifiedRepairMemorySettingsRow.js");
    assert.equal(TID_SETTINGS_VERIFIED_REPAIR_MEMORY_SWITCH, SWITCH);
    return function Wrapped() {
      return createElement(VerifiedRepairMemorySettingsRow);
    };
  });
  const state = () => document.querySelector(`[data-testid="${SWITCH}"]`)?.getAttribute("aria-checked");
  const stored = async () =>
    (JSON.parse(await readFile(env.settingsFile, "utf8")) as { verifiedRepairMemoryEnabled?: boolean }).verifiedRepairMemoryEnabled;
  try {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    assert.equal(state(), "false", "absent means off");
    assert.match(document.body.textContent ?? "", /Remember verified repairs/u);
    assert.match(document.body.textContent ?? "", /nothing is applied automatically/u);
    await env.click(SWITCH);
    await env.waitFor(() => state() === "true", "the persisted switch becomes true");
    assert.equal(await stored(), true);
    await env.click(SWITCH);
    await env.waitFor(() => state() === "false", "the persisted switch becomes false");
    assert.equal(await stored(), false);
  } finally {
    await env.dispose();
  }
});
