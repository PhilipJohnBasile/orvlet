// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/memoryAutoRecallSettings.test.ts
// Settings → Memory → Recall relevant memories automatically (specs/memory-auto-recall.md): on
// while the setting is absent, and the switch writes `memoryAutoRecallEnabled` through the real
// settings service, which the Host sends to new tasks as a runtime preference.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { act, createElement } from "react";
import { appSettingsPatchSchema } from "@orvlet/shared";
import { settingsHarness } from "./settingsUiHarness.js";

const SWITCH = "settings-memory-auto-recall-switch";

test("the setting is a boolean patch key", () => {
  assert.equal(appSettingsPatchSchema.shape.memoryAutoRecallEnabled.safeParse(false).success, true);
  assert.equal(appSettingsPatchSchema.shape.memoryAutoRecallEnabled.safeParse("off").success, false);
});

test("the switch is on by default and stores the user's choice", async () => {
  const env = await settingsHarness(async () => {
    const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
    const { MemoryAutoRecallSettingsRow, TID_SETTINGS_MEMORY_AUTO_RECALL_SWITCH } = await import(
      "../src/settings/MemoryAutoRecallSettingsRow.js"
    );
    assert.equal(TID_SETTINGS_MEMORY_AUTO_RECALL_SWITCH, SWITCH);
    return function Wrapped() {
      return createElement(OrvletIntlProvider, null, createElement(MemoryAutoRecallSettingsRow));
    };
  });
  const state = () => document.querySelector(`[data-testid="${SWITCH}"]`)?.getAttribute("aria-checked");
  const stored = async () =>
    (JSON.parse(await readFile(env.settingsFile, "utf8")) as { memoryAutoRecallEnabled?: boolean }).memoryAutoRecallEnabled;
  try {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    assert.equal(state(), "true", "absent means on");
    assert.match(document.body.textContent ?? "", /Recall relevant memories automatically/u);
    assert.match(document.body.textContent ?? "", /adds up to three that clearly match/u);

    await env.click(SWITCH);
    await env.waitFor(() => state() === "false", "the persisted switch becomes false");
    assert.equal(await stored(), false);
    assert.equal((await env.settingService.get()).memoryAutoRecallEnabled, false);
    assert.equal(state(), "false");

    await env.click(SWITCH);
    await env.waitFor(() => state() === "true", "the persisted switch becomes true");
    assert.equal(await stored(), true);
    assert.equal(state(), "true");
  } finally {
    await env.dispose();
  }
});
