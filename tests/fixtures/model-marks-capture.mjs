// Proof capture for the model/provider marks (specs/provider-neutral-models.md, "Model presentation"):
// the composer trigger, the provider groups, and the model rows with their marks. Scripted fixture
// model only; the fixture provider uses the local CPU mark and the SVG monogram fallback.
import { runRealApp } from "./trd-real-app-common.mjs";

await runRealApp({
  name: "model-marks-capture",
  scope: "Source Electron app on a disposable profile: provider and model marks in the model picker",
  settings: {
    settingsSyncFirstRunPromptHandled: true,
    settingsMigrationBannerDismissed: true,
    themePreference: process.env.ORVLET_TEST_THEME === "dark" ? "orvlet-dark" : "orvlet-light",
  },
  script: [{ text: ["Done."] }],
  async run({ page, check, shot }) {
    await page.getByTestId("v4-composer-input").waitFor({ timeout: 60_000 });
    await page.waitForTimeout(500);
    const trigger = page.getByTestId("chat-model-select-trigger");
    await trigger.click();
    await page.locator('[role="menu"]').first().waitFor({ timeout: 30_000 });
    await page.waitForTimeout(600);
    await page.mouse.move(2, 2);
    await shot("01-model-picker");
    // Small catalogs are flat now: the model row is already visible under its provider heading.
    // Larger catalogs still use a provider submenu, so keyboard-open it when needed.
    let item = page.locator('[data-testid^="chat-model-select-item-"]').first();
    if ((await item.count()) === 0) {
      const provider = page.locator("[data-model-provider-key]").filter({ hasText: "Fixture" }).first();
      await provider.focus();
      await page.keyboard.press("ArrowRight");
      item = page.locator('[data-testid^="chat-model-select-item-"]').first();
    }
    await item.waitFor({ timeout: 15_000 });
    await page.waitForTimeout(6000);
    await shot("02-model-items");
    await check("Provider groups and model rows carry marks", {
      providers: await page.locator("[data-model-provider-key]").count(),
      items: await page.locator('[data-testid^="chat-model-select-item-"]').count(),
      modelMarks: await page.locator("[data-model-mark]").count(),
    });
  },
});
