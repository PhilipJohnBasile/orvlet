// Rows P3-1 and P3-3 (specs/ui-redesign.md "Phase 2 and 3"): with uiLayout "new", the composer's + menu ends with Manage capabilities…,
// which opens Settings on one Capabilities tab list; each tab opens its existing page. Run via the fixture queue.
import { assert, runRealApp, waitFor } from "./trd-real-app-common.mjs";

const NAV = (id) => `settings-section-nav-${id}`;

await runRealApp({
  name: "capabilities-sheet-rowP31",
  scope: "Source Electron app on a disposable profile with uiLayout new",
  async run({ page, check, shot }) {
    const composer = page.getByTestId("v4-composer-input");
    await composer.waitFor({ timeout: 30_000 });
    // Switch to the new layout the way a user does: Cmd+K, "ui layout".
    await page.keyboard.press("Meta+k");
    await page.locator("[cmdk-input]").first().fill("ui layout");
    const layout = page.getByTestId("command-center-setting-uiLayout");
    await layout.waitFor({ timeout: 15_000 });
    await layout.click();
    await waitFor(async () => (await layout.getByTestId("command-center-setting-value").innerText()).trim() === "new", "the layout to read new", 15_000);
    await page.keyboard.press("Escape");
    // The + button of the composer.
    await page.getByTestId("chat-attachment-button").click();
    const manage = page.getByTestId("v4-composer-manage-capabilities");
    await manage.waitFor({ timeout: 15_000 });
    await shot("1-plus-menu");
    await check("The + menu offers Manage capabilities… in the new layout");
    await manage.click();
    await page.getByTestId(NAV("plugin")).waitFor({ timeout: 30_000 });
    const navIds = await page.locator('[data-testid^="settings-section-nav-"]').evaluateAll((nodes) => nodes.map((n) => n.getAttribute("data-testid").replace("settings-section-nav-", "")));
    assert.deepEqual(navIds.slice(0, 8).sort(), ["commands", "connectors", "extensions", "mcp", "mcpApps", "plugin", "skill", "subagents"].sort(), JSON.stringify(navIds));
    assert.equal(navIds.length, 8, `only the capability pages are listed: ${JSON.stringify(navIds)}`);
    await shot("2-capabilities");
    await check("Settings shows one Capabilities tab list of eight pages, not the full Settings nav", { navIds });
    for (const id of ["connectors", "mcp", "skill"]) {
      await page.getByTestId(NAV(id)).click();
      await waitFor(async () => (await page.getByTestId(NAV(id)).getAttribute("aria-current")) === "page", `${id} to be current`, 15_000);
    }
    await shot("3-skills");
    await check("Each capability tab opens its existing page");
  },
});
