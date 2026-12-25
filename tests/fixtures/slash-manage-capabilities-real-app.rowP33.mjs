// Row P3-3 (specs/ui-redesign.md): with uiLayout "new", typing / in the composer lists "Manage capabilities…"; choosing it opens
// the Capabilities sheet and inserts no text; a typed word that matches nothing ends the list with a search of the capabilities
// for it, which opens Plugins with that word in the search box. Run via the fixture queue.
import { assert, runRealApp, waitFor } from "./trd-real-app-common.mjs";

await runRealApp({
  name: "slash-manage-capabilities-rowP33",
  scope: "Source Electron app on a disposable profile with uiLayout new",
  async run({ page, check, shot }) {
    const composer = page.getByTestId("v4-composer-input");
    await composer.waitFor({ timeout: 30_000 });
    await page.keyboard.press("Meta+k");
    await page.locator("[cmdk-input]").first().fill("ui layout");
    const layout = page.getByTestId("command-center-setting-uiLayout");
    await layout.waitFor({ timeout: 15_000 });
    await layout.click();
    await waitFor(async () => (await layout.getByTestId("command-center-setting-value").innerText()).trim() === "new", "the layout to read new", 15_000);
    await page.keyboard.press("Escape");
    await composer.click();
    await page.keyboard.type("/capab");
    const option = page.getByText("Manage capabilities…", { exact: false }).first();
    await option.waitFor({ timeout: 15_000 });
    await shot("1-slash-list");
    await check("Typing /capab lists Manage capabilities… in the new layout");
    await page.keyboard.press("Enter");
    await page.getByTestId("settings-section-nav-plugin").waitFor({ timeout: 30_000 });
    await shot("2-capabilities");
    await check("Choosing it opens the Capabilities sheet on Plugins");
    await page.getByRole("button", { name: "Back to workspace" }).click();
    const text = (await page.getByTestId("v4-composer-input").innerText()).trim();
    assert.ok(!text.includes("capabilities"), `no command text was inserted: ${JSON.stringify(text)}`);
    await check("The composer text was not changed by the command", { text });

    // Type-ahead: a word that matches nothing installed ends the list with a search of the capabilities for it.
    const composerAgain = page.getByTestId("v4-composer-input");
    await composerAgain.click();
    await page.keyboard.type("/zzgithubfinder");
    const find = page.getByText('Find "zzgithubfinder" in capabilities…', { exact: false }).first();
    await find.waitFor({ timeout: 15_000 });
    await shot("3-slash-find");
    await check('Typing /zzgithubfinder (nothing installed matches) lists Find "zzgithubfinder" in capabilities…');
    await page.keyboard.press("Enter");
    await page.getByTestId("settings-section-nav-plugin").waitFor({ timeout: 30_000 });
    await waitFor(async () => (await page.locator("input").evaluateAll((nodes) => nodes.some((n) => n.value === "zzgithubfinder"))), "the Plugins search box to hold the typed word", 15_000);
    await shot("4-search-prefilled");
    await check("Choosing it opens the Plugins page with the typed word already in its search box");
  },
});
