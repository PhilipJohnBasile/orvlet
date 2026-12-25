// Row P5-2 (specs/ui-in-context-settings.md): Remote sheet from the sidebar footer in the real app.
import assert from "node:assert/strict";
import { runRealApp } from "./trd-real-app-common.mjs";

await runRealApp({
  name: "remote-sheet-p52",
  scope: "P5-2",
  settings: { uiLayout: "new" },
  script: [{ text: ["Ready."] }],
  async run({ page, check, shot }) {
    await page.getByTestId("app-menu-trigger").first().click({ timeout: 60_000 });
    await page.getByTestId("remote-sheet-open").click({ timeout: 15_000 });
    const sheet = page.getByTestId("remote-sheet");
    await sheet.waitFor({ timeout: 15_000 });
    await shot("01-remote-tab");
    await check("Remote sheet opens from the footer menu", {});
    await page.getByTestId("remote-sheet-tab-channels").click();
    await page.getByText("Messaging", { exact: false }).first().waitFor({ timeout: 15_000 });
    assert.ok(await sheet.isVisible());
    await check("Messaging channels tab shows in the same sheet", {});
    await shot("02-channels-tab");
  },
});
