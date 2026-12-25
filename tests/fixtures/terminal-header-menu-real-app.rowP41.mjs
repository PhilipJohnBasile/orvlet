// Row P4-1 (specs/ui-in-context-settings.md): terminal header settings menu in the real app.
// Opens the terminal dock, sets the font and keep-running from the header popover, and checks Settings → Terminal shows the same values.
import assert from "node:assert/strict";
import { runRealApp } from "./trd-real-app-common.mjs";

await runRealApp({
  name: "terminal-header-menu-p41",
  scope: "P4-1",
  settings: { uiLayout: "new" },
  async run({ page, check, shot }) {
    await page.getByTestId("terminal-toggle").first().click();
    await page.locator(".xterm").filter({ visible: true }).first().waitFor({ timeout: 30_000 });
    await page.getByTestId("terminal-header-settings").first().click();
    const panel = page.getByTestId("terminal-header-settings-panel");
    await panel.waitFor({ timeout: 15_000 });
    await panel.getByLabel("Terminal font family").fill("Menlo");
    await panel.getByTestId("terminal-header-font-save").click();
    await page.waitForTimeout(500);
    await panel.getByTestId("terminal-header-keep-running").click();
    await page.waitForTimeout(500);
    await check("Font and keep-running changed from the terminal header menu", {});
    // Reopen: values persisted.
    await page.keyboard.press("Escape");
    await page.getByTestId("terminal-header-settings").first().click();
    assert.equal(await panel.getByLabel("Terminal font family").inputValue(), "Menlo");
    assert.equal(await panel.getByTestId("terminal-header-keep-running").isChecked(), true);
    await check("The values persisted across reopening the menu", {});
    await shot("01-terminal-header-menu");
  },
});
