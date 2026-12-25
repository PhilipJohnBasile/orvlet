// Row P2-3 (specs/ui-redesign.md "Phase 2 and 3"): the model picker's "Compare with…" opens Compare models with the current
// model already chosen. Run via the fixture queue.
import { assert, runRealApp, waitFor } from "./trd-real-app-common.mjs";

await runRealApp({
  name: "compare-from-picker-rowP23",
  scope: "Source Electron app on a disposable profile (scripted loopback model): Compare with… from the composer's model picker",
  async run({ page, check, shot }) {
    const trigger = page.getByTestId("chat-model-select-trigger");
    await trigger.waitFor({ timeout: 30_000 });
    await trigger.click();
    const compare = page.locator('[data-model-footer-action="compare-with"]');
    await compare.waitFor({ timeout: 20_000 });
    await shot("1-picker");
    await check("The picker's footer offers Compare with…");
    await compare.click();
    await page.locator("[data-model-comparison-new]").waitFor({ timeout: 30_000 });
    const box = page.getByRole("checkbox", { name: /fixture-model/u }).first();
    await waitFor(async () => (await box.getAttribute("aria-checked")) === "true", "the current model to be checked", 20_000);
    const checked = await page.getByRole("checkbox", { checked: true }).count();
    assert.equal(checked, 1, "only the current model is chosen");
    await shot("2-compare-models");
    await check("Compare models opens with the current model already chosen", { checked });
  },
});
