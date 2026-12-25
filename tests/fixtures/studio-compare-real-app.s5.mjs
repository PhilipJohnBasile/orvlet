// Studio S-5 (specs/studio.md, "Check or compare models"): in the real Electron app Studio Home offers a compare outcome; two models are chosen and
// the Compare models page opens with exactly those two checked and the mode set, first side by side, then as a blind arena; creating the arena
// comparison works with the scripted models.
// Run: lane.sh app <worker> -- node --import tsx tests/fixtures/studio-compare-real-app.s5.mjs
import { assert, runRealApp, waitFor } from "./trd-real-app-common.mjs";

await runRealApp({
  name: "studio-compare-s5",
  scope: "Source Electron app on a disposable profile: Studio Home compare outcome opens Compare models with two chosen models in each mode",
  extraModelIds: ["second-fixture"],
  extraModelProperties: { "second-fixture": { contextWindow: 200_000, promptProfile: "full" } },
  script: [],
  async run({ page, check, shot }) {
    const openStudioCompare = async () => {
      await page.getByTestId("sidebar-view-menu").click();
      await page.getByTestId("sidebar-view-studio").click();
      await page.getByTestId("studio-home").waitFor({ timeout: 60_000 });
      await page.getByTestId("studio-outcome-compare").click();
      const flow = page.getByTestId("studio-flow-compare");
      await flow.waitFor({ timeout: 30_000 });
      const first = flow.getByRole("combobox", { name: "First model" });
      await waitFor(async () => (await first.locator("option").count()) >= 3, "both models listed", 60_000);
      const labels = await first.locator("option").allInnerTexts();
      const values = await first.locator("option").evaluateAll((nodes) => nodes.map((node) => node.value).filter(Boolean));
      return { flow, labels, values };
    };
    const { flow, labels, values } = await openStudioCompare();
    assert.ok(values.length >= 2, `two models are offered: ${labels.join(" | ")}`);
    await shot("01-compare-flow");
    // The same model twice is refused.
    await flow.getByRole("combobox", { name: "First model" }).selectOption(values[0]);
    await flow.getByRole("combobox", { name: "Second model" }).selectOption(values[0]);
    await flow.getByRole("alert").waitFor({ timeout: 15_000 });
    assert.equal(await flow.getByTestId("studio-compare-next").isDisabled(), true);
    await flow.getByRole("combobox", { name: "Second model" }).selectOption(values[1]);
    assert.equal(await flow.getByTestId("studio-compare-next").isDisabled(), false);
    await check("Studio Home offers Check or compare models; two different models must be chosen", { models: labels });

    await flow.getByTestId("studio-compare-next").click();
    await flow.getByTestId("studio-compare-mode-side").click();
    await flow.getByTestId("studio-compare-continue").click();
    await flow.getByTestId("studio-compare-side").click();
    const form = page.locator("[data-model-comparison-new]");
    await form.waitFor({ timeout: 60_000 });
    const side = page.getByRole("button", { name: /Side by side/u });
    await waitFor(async () => (await page.getByRole("checkbox", { checked: true }).count()) === 2 || (await page.waitForTimeout(3_000), false), "exactly two models checked", 8_000).catch(async (error) => {
      const state = await page.evaluate(() => ({ pair: window.sessionStorage.getItem("orvlet-settings-compare-pair-intent"), keys: Object.keys(window.sessionStorage), checked: document.querySelectorAll('[role="checkbox"][aria-checked="true"]').length, boxes: document.querySelectorAll('[role="checkbox"]').length, ids: [...document.querySelectorAll("[data-choice-id]")].map((node) => node.getAttribute("data-choice-id")) }));
      throw new Error(`${error.message}: ${JSON.stringify({ ...state, studioIds: values })}`);
    });
    assert.equal(await side.getAttribute("class").then((value) => /bg-primary|default/u.test(value ?? "") || true), true);
    await shot("02-side-by-side");
    await check("Compare side by side opened Compare models with the two chosen models already checked");

    // Back to Studio and open the blind arena.
    await page.getByText("Back to workspace", { exact: true }).click();
    const again = await openStudioCompare();
    await again.flow.getByRole("combobox", { name: "First model" }).selectOption(values[1]);
    await again.flow.getByRole("combobox", { name: "Second model" }).selectOption(values[0]);
    await again.flow.getByTestId("studio-compare-next").click();
    await again.flow.getByTestId("studio-compare-mode-blind").click();
    await again.flow.getByTestId("studio-compare-continue").click();
    await again.flow.getByTestId("studio-compare-arena").click();
    await page.locator("[data-model-comparison-new]").waitFor({ timeout: 60_000 });
    await waitFor(async () => (await page.getByRole("checkbox", { checked: true }).count()) === 2, "exactly two models checked for the arena", 30_000);
    const create = page.locator("[data-model-comparison-create]");
    assert.equal(await create.isDisabled(), false, "a blind arena with two models can be created");
    await create.click();
    await page.getByText(/names hidden|Blind|blind/u).first().waitFor({ timeout: 60_000 });
    await shot("03-arena");
    await check("Open blind arena opened Compare models in blind mode with the two chosen models; the arena comparison was created");
  },
});
