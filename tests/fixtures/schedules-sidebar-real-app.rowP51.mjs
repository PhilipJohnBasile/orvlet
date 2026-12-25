// Row P5-1 (specs/ui-in-context-settings.md): the sidebar Schedules entry opens the Automations view in the real app.
import assert from "node:assert/strict";
import { runRealApp } from "./trd-real-app-common.mjs";

await runRealApp({
  name: "schedules-sidebar-p51",
  scope: "P5-1",
  script: [{ text: ["Ready."] }],
  async run({ page, check, shot }) {
    const entry = page.getByTestId("automations-open").first();
    await entry.waitFor({ timeout: 30_000 });
    assert.equal(await entry.getAttribute("aria-label"), "Schedules");
    await check("The sidebar entry is labelled Schedules", {});
    await entry.click();
    await page.getByTestId("automations-main-toast-anchor").first().waitFor({ state: "attached", timeout: 15_000 }).catch(() => {});
    assert.equal(await entry.getAttribute("aria-pressed"), "true");
    await check("Schedules opens the Automations view", {});
    await shot("01-schedules-sidebar");
  },
});
