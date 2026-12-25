// Clean-pro climb phase 4b/4d evidence (specs/clean-pro-ui.md): the Device screen pane, its icon toolbar, the shared
// Select, the segmented Light/Dark control, the Tools drawer and the command palette entries, in the real source
// Electron app, with the fake simctl of ./fake-simctl.mjs (no simulator is booted).
// Run: lane.sh app ui-clean-4 -- env ORVLET_TEST_THEME=light ORVLET_TEST_OUT_DIR=<dir> node --import tsx tests/fixtures/ui-climb-device-pane.mjs
import { assert, runRealApp, sendMessage } from "./trd-real-app-common.mjs";
import { FAKE_SIM_NAME, installFakeSimctl } from "./fake-simctl.mjs";

const captured = [];
const missed = [];
let fake;

await runRealApp({
  name: "ui-climb-device-pane",
  scope: "Source Electron app on a disposable profile with a fake simctl: Device screen pane toolbar, Tools drawer and palette entries",
  settings: {
    settingsSyncFirstRunPromptHandled: true,
    settingsMigrationBannerDismissed: true,
    themePreference: process.env.ORVLET_TEST_THEME === "dark" ? "orvlet-dark" : "orvlet-light",
  },
  script: [{ text: ["Ready."] }],
  async beforeLaunch(fixture) {
    fake = await installFakeSimctl(fixture);
    await fake.enable();
  },
  async run({ page, check, shot }) {
    const step = async (name, fn) => {
      try {
        await fn();
        await page.waitForTimeout(600);
        await shot(name);
        captured.push(name);
      } catch (error) {
        missed.push(`${name}: ${String(error).split("\n")[0]}`);
        await page.keyboard.press("Escape").catch(() => {});
      }
    };
    await sendMessage(page, "Hello.", "Ready.", 120_000);
    await page.getByTestId("side-pane-toggle").first().click({ timeout: 15_000 });
    await page.getByTestId("workbench-tools-landing").waitFor({ timeout: 30_000 });

    await step("01-open-a-surface", async () => {});
    // The "+" add-tab menu lives in the tab strip, so open one surface first (Changes).
    await page.getByTestId("workbench-tools-landing").getByRole("button", { name: "Changes", exact: true }).click({ timeout: 15_000 });
    await page.getByTestId("session-activity-bar").waitFor({ timeout: 30_000 });
    await step("02-device-list", async () => {
      await page.locator("[data-side-pane-add-trigger]").first().click({ timeout: 15_000 });
      await page.locator('[data-side-pane-add-item="device-screen"]').click({ timeout: 15_000 });
      await page.getByTestId("device-screen-list").waitFor({ timeout: 30_000 });
    });
    await step("03-device-pane", async () => {
      await page.getByTestId("device-screen-list").getByRole("button").filter({ hasText: FAKE_SIM_NAME }).first().click({ timeout: 15_000 });
      await page.getByTestId("simulator-controls").waitFor({ timeout: 60_000 });
    });
    assert.equal(await page.getByTestId("simulator-controls").locator("select:not([aria-hidden=true])").count(), 0, "no native select in the device controls");
    // Council round 1 item 12: labeled buttons for the frequent actions, a labeled More menu for the rest, and the
    // device state as its own element that never truncates.
    for (const [id, label] of [["simulator-button-home", "Home"], ["simulator-button-lock", "Lock"], ["simulator-screenshot", "Screenshot"], ["simulator-record", "Record"]]) {
      assert.equal(await page.getByTestId(id).evaluate((node) => node.textContent?.trim() ?? ""), label, `${id} shows its label`);
    }
    assert.equal(await page.getByTestId("simulator-more").getAttribute("aria-label"), "More");
    // An even grid, not a ragged wrap: all four labeled buttons have the same width, and their left edges form columns.
    const boxes = await page.getByTestId("simulator-buttons").locator("button").evaluateAll((nodes) => nodes.map((node) => { const rect = node.getBoundingClientRect(); return { left: Math.round(rect.left), width: Math.round(rect.width) }; }));
    assert.ok(Math.max(...boxes.map((box) => box.width)) - Math.min(...boxes.map((box) => box.width)) <= 2, `equal button widths ${JSON.stringify(boxes)}`);
    assert.ok(new Set(boxes.map((box) => box.left)).size <= 4, `left edges form at most four columns ${JSON.stringify(boxes)}`);
    const state = page.getByTestId("simulator-menu-state");
    assert.equal((await state.innerText()).trim(), "Booted");
    assert.ok(await state.evaluate((node) => node.scrollWidth <= node.clientWidth + 1), "the device state is not clipped");
    await step("04-device-toolbar-hover", async () => {
      await page.getByTestId("simulator-screenshot").hover();
    });
    await step("04b-device-more-menu", async () => {
      await page.getByTestId("simulator-more").click();
      await page.getByRole("menuitem", { name: "Rotate left", exact: true }).waitFor({ timeout: 10_000 });
      const items = await page.getByRole("menuitem").allInnerTexts();
      assert.deepEqual(items.map((text) => text.trim()), ["Volume up", "Volume down", "Rotate left", "Rotate right", "Choose folder", "Detach"].filter((label) => label !== "Detach" || items.some((text) => /Detach/u.test(text))));
    });
    await page.keyboard.press("Escape");
    await step("05-device-select-open", async () => {
      await page.getByTestId("simulator-menu").click();
      await page.getByRole("option").first().waitFor({ timeout: 10_000 });
    });
    await page.keyboard.press("Escape");
    await step("06-device-tools-drawer", async () => {
      await page.getByTestId("simulator-tools-toggle").click();
      await page.getByTestId("simulator-tools-drawer").waitFor({ timeout: 15_000 });
      await page.waitForFunction(() => document.querySelector('[data-testid="simulator-tools-appearance-light"]')?.getAttribute("data-state") === "on", null, { timeout: 30_000 });
    });
    await step("07-device-tools-dark", async () => {
      await page.getByTestId("simulator-tools-appearance-dark").click();
      await page.waitForFunction(() => document.querySelector('[data-testid="simulator-tools-appearance-dark"]')?.getAttribute("data-state") === "on", null, { timeout: 30_000 });
    });
    await step("08-device-tools-permission", async () => {
      await page.getByTestId("simulator-tools-app").click();
      await page.getByRole("option", { name: "Safari", exact: true }).click();
      await page.getByTestId("simulator-tools-permission-grant").waitFor({ timeout: 15_000 });
      await page.getByTestId("simulator-tools-permission-grant").click();
      await page.waitForFunction(() => document.querySelector('[data-testid="simulator-tools-permission-grant"]')?.getAttribute("data-state") === "on", null, { timeout: 30_000 });
    });
    await step("09-palette-device-entries", async () => {
      await page.getByText("Command palette", { exact: true }).first().click({ timeout: 15_000 });
      const search = page.getByPlaceholder("Search actions, tasks, or files");
      await search.waitFor({ timeout: 15_000 });
      await search.fill("Device:");
      await page.getByText("Device: Press Home", { exact: true }).first().waitFor({ timeout: 10_000 });
    });
    await step("10-palette-runs-device-action", async () => {
      await page.getByText("Device: Press Home", { exact: true }).first().click({ timeout: 10_000 });
      // The shipped control port reports honestly that simctl cannot press hardware buttons: the palette reached the pane.
      await page.getByTestId("simulator-error").waitFor({ timeout: 15_000 });
      assert.match(await page.getByTestId("simulator-error").innerText(), /Hardware buttons are not available/u);
    });
    await check("Device pane captured", { captured, missed });
    assert.deepEqual(missed, [], `all device steps captured: ${missed.join("; ")}`);
  },
});
