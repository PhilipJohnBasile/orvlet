// Row P6-1 (specs/ui-in-context-settings.md): the new layout's Settings lists six pages; a retired section id lands on its home.
import assert from "node:assert/strict";
import { runRealApp } from "./trd-real-app-common.mjs";

await runRealApp({
  name: "settings-six-pages-p61",
  scope: "P6-1",
  settings: { uiLayout: "new" },
  script: [{ text: ["Ready."] }],
  async run({ page, check, shot }) {
    await page.keyboard.press("Meta+,");
    const nav = page.getByRole("navigation", { name: "Sections" }).first();
    await nav.waitFor({ timeout: 60_000 });
    const entries = nav.locator("button[data-testid]");
    const labels = (await entries.allInnerTexts()).map((text) => text.trim());
    assert.deepEqual(labels, ["General", "Appearance", "Privacy & data", "Keyboard", "Advanced", "About"]);
    await check("the nav lists exactly the six pages", {});
    await shot("01-six-pages");
    // "dataStorage" is a retired section id whose home is Privacy & data: its heading is stacked on that page.
    await nav.getByRole("button", { name: "Privacy & data" }).click();
    const stacked = page.locator('[data-settings-page-section="dataStorage"]');
    await stacked.waitFor({ timeout: 15_000 });
    assert.ok(await stacked.isVisible());
    await check("a retired section id (dataStorage) is stacked on its home page", {});
    await shot("02-privacy-and-data");
  },
});
