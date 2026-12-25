// Probe (Dec 11 ui-live-d): open the real Electron app, open the workspace Council drawer, visit every tab and
// record its visible text + a screenshot, so rows 3391/3392/3394/3406/3407/3408/3410/3411/3428 can be judged on
// what the live app actually shows. Run: ORVLET_TEST_OUT_DIR=<dir> node --import tsx tests/fixtures/ui-live-d-council-drawer-probe.mjs
import { runRealApp, assert, waitFor, writeFile, join } from "./trd-real-app-common.mjs";

await runRealApp({
  name: "ui-live-d-council-drawer-probe",
  scope: "Source Electron app on a disposable profile: workspace Council drawer tabs",
  script: [{ text: ["Done."] }],
  run: async ({ page, check, shot, directory }) => {
    await shot("00-start");
    await writeFile(join(directory, "start-body.txt"), (await page.locator("body").innerText()).slice(0, 4000));
    const slot = page.getByTestId("workspace-council-header-slot");
    if (!(await slot.count())) {
      const composer = page.getByTestId("v4-composer-input");
      await composer.fill("hello");
      await composer.press("Escape");
      await page.getByTestId("v4-composer-send").click();
      await waitFor(async () => (await page.getByText("Done.", { exact: true }).count()) > 0, "answer", 90_000);
    }
    const found = await waitFor(async () => (await slot.count()) > 0, "council header slot", 20_000).then(() => true, () => false);
    if (!found) {
      const ids = await page.locator("[data-testid*=council]").evaluateAll((nodes) => nodes.map((n) => n.getAttribute("data-testid")));
      const headerIds = await page.locator('[data-testid^="workspace-header"]').evaluateAll((nodes) => nodes.map((n) => n.getAttribute("data-testid")));
      await writeFile(join(directory, "no-slot.json"), JSON.stringify({ ids, headerIds }, null, 2));
      throw new Error("council header slot missing: " + JSON.stringify({ ids, headerIds }));
    }
    await check("header slot present", { text: (await slot.innerText()).slice(0, 400) });
    await shot("00-header");
    await page.getByTestId("workspace-council-drawer-toggle").click();
    await page.getByTestId("workbench-council-drawer").waitFor();
    const tabs = await page.locator('[data-testid^="workbench-tab-"]').evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute("data-testid")));
    await check("tabs", { tabs });
    const dump = {};
    for (const id of tabs) {
      await page.getByTestId(id).click();
      const panel = page.getByTestId(id.replace("workbench-tab-", "workbench-tabpanel-"));
      await panel.waitFor();
      dump[id] = await panel.innerText();
      await shot(`tab-${id.replace("workbench-tab-", "")}`);
    }
    dump.drawer = await page.getByTestId("workbench-council-drawer").innerText();
    await writeFile(join(directory, "tab-text.json"), JSON.stringify(dump, null, 2));
    assert.ok(Object.keys(dump).length > 1);
    await check("tabs dumped", { count: tabs.length });
  },
});
