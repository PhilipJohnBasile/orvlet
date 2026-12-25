// Row P6-2 (specs/ui-in-context-settings.md): the "Settings have moved" notice is retired.
import assert from "node:assert/strict";
import { runRealApp } from "./trd-real-app-common.mjs";

await runRealApp({
  name: "migration-banner-p62",
  scope: "P6-2",
  script: [{ text: ["Ready."] }],
  settings: { uiLayout: "new" },
  async run({ page, check, shot }) {
    await page.getByTestId("v4-composer-input").waitFor({ timeout: 90_000 });
    assert.equal(await page.getByTestId("settings-migration-banner").count(), 0);
    await shot("01-no-banner");
    await check("The retired settings notice is absent", {});
  },
});
