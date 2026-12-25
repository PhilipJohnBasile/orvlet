// Row v829 (specs/standalone-desktop.md "Opt-in z.ai and BigModel providers"): the provider picker lists z.ai and BigModel as templates,
// and nothing is configured or contacted until the user adds one. The live chat leg needs the user's own API key and is not run here.
import { assert, runRealApp } from "./trd-real-app-common.mjs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

await runRealApp({
  name: "glm-templates-rowv829",
  scope: "Source Electron app on a disposable profile: Add provider template list contains z.ai and BigModel; no provider is configured",
  async run({ page, check, shot, fixture }) {
    await page.getByTestId("task-settings-button").click();
    await page.getByTestId("settings-section-nav-modelProvider").click();
    await page.getByTestId("model-provider-add-provider-button").click();
    await page.getByTestId("model-provider-template-picker").waitFor({ timeout: 30_000 });
    const zaiCard = page.getByText("Z.ai (GLM)", { exact: true }).first();
    const bigCard = page.getByText("BigModel (GLM, China)", { exact: true }).first();
    await zaiCard.waitFor({ timeout: 30_000 });
    await bigCard.waitFor({ timeout: 30_000 });
    await zaiCard.scrollIntoViewIfNeeded();
    const zai = await zaiCard.innerText();
    const big = await bigCard.innerText();
    await shot("1-picker");
    await check("The Add provider picker lists Z.ai (GLM) and BigModel (GLM, China)", { zai, big });
    // Nothing is configured: the saved provider config has no provider that uses either template.
    const files = [];
    for (const dir of [".orvlet/v2", ".orvlet"]) {
      for (const name of await readdir(join(fixture.home, dir)).catch(() => [])) if (name.endsWith(".json")) files.push(join(fixture.home, dir, name));
    }
    const texts = await Promise.all(files.map((file) => readFile(file, "utf8").catch(() => "")));
    const hits = files.filter((_, index) => /api\.z\.ai|open\.bigmodel\.cn|"templateId":\s*"(zai|bigmodel)"/u.test(texts[index]));
    assert.deepEqual(hits, [], "no saved provider or setting names either endpoint");
    await check("No saved configuration names either provider before the user adds one", { filesChecked: files.length });
  },
});
