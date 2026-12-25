// Row P2-1 (specs/ui-redesign.md "Phase 2 and 3"): with the new layout, the model picker's Manage models opens Settings with one Models
// tab list (on this Mac, get models, connections, compare, evaluate); each tab opens its existing page. Run via the fixture queue.
import { assert, runRealApp, waitFor } from "./trd-real-app-common.mjs";

const NAV = (id) => `settings-section-nav-${id}`;

await runRealApp({
  name: "models-sheet-rowP21",
  scope: "Source Electron app on a disposable profile: Models sheet from the model picker in the new layout",
  async run({ page, check, shot }) {
    await page.getByTestId("v4-composer-input").waitFor({ timeout: 30_000 });
    await page.keyboard.press("Meta+k");
    await page.locator("[cmdk-input]").first().fill("ui layout");
    const layout = page.getByTestId("command-center-setting-uiLayout");
    await layout.waitFor({ timeout: 15_000 });
    await layout.click();
    await waitFor(async () => (await layout.getByTestId("command-center-setting-value").innerText()).trim() === "new", "the layout to read new", 15_000);
    await page.keyboard.press("Escape");
    await page.getByTestId("chat-model-select-trigger").click();
    await page.locator('[data-model-footer-action="manage-models"]').click();
    await page.getByTestId(NAV("modelProvider")).waitFor({ timeout: 30_000 });
    const navIds = await page.locator('[data-testid^="settings-section-nav-"]').evaluateAll((nodes) => nodes.map((n) => n.getAttribute("data-testid").replace("settings-section-nav-", "")));
    assert.deepEqual(navIds, ["localModels", "modelLibrary", "modelProvider", "modelComparisons", "evaluations"], JSON.stringify(navIds));
    await shot("1-models");
    await check("Manage models opens one Models tab list of five pages, not the full Settings nav", { navIds });
    for (const id of ["modelComparisons", "evaluations", "modelLibrary"]) {
      await page.getByTestId(NAV(id)).click();
      await waitFor(async () => (await page.getByTestId(NAV(id)).getAttribute("aria-current")) === "page", `${id} to be current`, 15_000);
    }
    await shot("2-library");
    await check("Each Models tab opens its existing page");
  },
});
