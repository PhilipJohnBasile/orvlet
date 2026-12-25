// Row P4-3 (specs/ui-in-context-settings.md): composer tool settings popover in the real app. Web search,
// Computer Use, Browser and Memory are configured there: the Browser row enables the bundled Browser Use tool
// through the same plugin store as Settings > Browser, and Memory keeps its stored switch.
// Run through the fixture queue: node scripts/run-fixture-queue.mjs submit --fixture tests/fixtures/composer-tool-popover-real-app.rowP43.mjs --out <dir>
import assert from "node:assert/strict";
import { runRealApp, waitFor } from "./trd-real-app-common.mjs";

await runRealApp({
  name: "composer-tool-popover-p43",
  scope: "P4-3: composer tools popover configures web search, computer use, browser and memory",
  settings: { uiLayout: "classic" },
  script: [{ text: ["Ready."] }],
  async run({ page, check, shot }) {
    const openPanel = async () => {
      // Control grouping: Tool settings now lives in the composer's Options popover.
      if (!(await page.getByTestId("composer-tool-settings").first().isVisible().catch(() => false))) {
        await page.getByTestId("v4-composer-options").first().click();
      }
      await page.getByTestId("composer-tool-settings").first().click();
      const panel = page.getByTestId("composer-tool-settings-panel");
      await panel.waitFor({ timeout: 15_000 });
      return panel;
    };
    let panel = await openPanel();
    for (const label of ["Web search", "Computer Use", "Browser", "Browser memory", "Memory"]) {
      assert.ok((await panel.getByText(label, { exact: true }).count()) > 0, `the popover lists ${label}`);
    }
    assert.ok((await panel.getByText("The agent still asks before using a tool the first time.", { exact: false }).count()) > 0, "the popover says the agent still asks at first use");
    await shot("01-composer-tool-settings");

    // Memory: the stored switch flips and stays flipped.
    const memory = panel.getByTestId("composer-tool-memory");
    const before = await memory.isChecked();
    await memory.click();
    await page.waitForTimeout(500);
    await page.keyboard.press("Escape");
    panel = await openPanel();
    assert.equal(await panel.getByTestId("composer-tool-memory").isChecked(), !before);
    await check("Memory toggled from the composer popover and persisted", { before });

    // Browser: the Browser Use tool itself is enabled from the same popover, through the plugin store.
    const browser = panel.getByTestId("composer-tool-browserUse");
    await browser.waitFor({ timeout: 30_000 });
    await waitFor(async () => (await browser.getAttribute("data-plugin")) === "present" && !(await browser.isDisabled()), "the browser plugin ready", 60_000);
    const pluginState = { plugin: await browser.getAttribute("data-plugin"), enabled: await browser.getAttribute("data-plugin-enabled"), disabled: await browser.isDisabled() };
    const enabledBefore = await browser.isChecked();
    await browser.click();
    const startedAt = Date.now();
    while (Date.now() - startedAt < 30_000) {
      if ((await page.getByTestId("composer-tool-browserUse").isChecked()) === !enabledBefore) break;
      await page.waitForTimeout(500);
    }
    const after = await page.getByTestId("composer-tool-browserUse");
    assert.equal(await after.isChecked(), !enabledBefore, `the Browser switch takes its new state: ${JSON.stringify({ pluginState, now: { plugin: await after.getAttribute("data-plugin"), enabled: await after.getAttribute("data-plugin-enabled"), disabled: await after.isDisabled() }, text: (await panel.innerText()).slice(-400) })}`);
    await page.keyboard.press("Escape");
    panel = await openPanel();
    assert.equal(await panel.getByTestId("composer-tool-browserUse").isChecked(), !enabledBefore, "the Browser switch keeps its new state");
    await shot("02-browser-enabled");
    await check("Browser is enabled from the composer popover and stays on after the popover is reopened", { enabledBefore });
    // The panel still says the agent asks before the first use; enabling a tool records no approval.
    assert.ok((await panel.getByText("The agent still asks before using a tool the first time.", { exact: false }).count()) > 0, "the popover keeps the first-use approval note");
    // Put the tool back the way it was.
    await page.getByTestId("composer-tool-browserUse").click();
    const putBackAt = Date.now();
    while (Date.now() - putBackAt < 30_000) {
      if ((await page.getByTestId("composer-tool-browserUse").isChecked()) === enabledBefore) break;
      await page.waitForTimeout(500);
    }
    assert.equal(await page.getByTestId("composer-tool-browserUse").isChecked(), enabledBefore, "the Browser switch returns to its first state");
    await page.keyboard.press("Escape");
  },
});
