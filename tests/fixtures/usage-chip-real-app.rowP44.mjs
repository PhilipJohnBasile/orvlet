// Row P4-4 (specs/ui-in-context-settings.md): the status-bar usage chip opens the usage view in the real app.
import assert from "node:assert/strict";
import { runRealApp, sendMessage } from "./trd-real-app-common.mjs";

await runRealApp({
  name: "usage-chip-p44",
  scope: "P4-4",
  script: [{ text: ["Ready."] }],
  async run({ page, check, shot }) {
    await sendMessage(page, "Hello.", "Ready.");
    const chip = page.locator("[data-status-bar-usage]");
    await chip.waitFor({ timeout: 60_000 });
    await chip.click();
    const popover = page.locator("[data-usage-chip-popover]");
    await popover.waitFor({ timeout: 30_000 });
    await popover.locator("[data-usage-session-explorer]").waitFor({ timeout: 60_000 });
    assert.ok(await popover.isVisible(), "usage popover visible");
    await shot("01-usage-chip");
    await check("The status-bar usage chip opens the usage view with the session explorer", {});
    await page.keyboard.press("Escape");
    await popover.waitFor({ state: "detached", timeout: 10_000 });
    await page.getByTestId("task-settings-button").click();
    await page.getByTestId("settings-section-nav-usage").waitFor({ timeout: 30_000 });
    await check("The Settings Usage page is still reachable", {});
  },
});
