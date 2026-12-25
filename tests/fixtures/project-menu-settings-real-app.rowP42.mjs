// Row P4-2 (specs/ui-in-context-settings.md): the project menu opens Git and worktrees, Project folders,
// Environment and Instructions and rules as a per-project dialog, and the values stay scoped to that project.
// Run through the fixture queue: node scripts/run-fixture-queue.mjs submit --fixture tests/fixtures/project-menu-settings-real-app.rowP42.mjs --out <dir>
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { runRealApp, waitFor } from "./trd-real-app-common.mjs";

await runRealApp({
  name: "project-menu-settings-p42",
  scope: "P4-2: project menu settings open as one per-project dialog",
  settings: { uiLayout: "new" },
  script: [{ text: ["Ready."] }],
  async run({ page, check, shot, ws, fixture }) {
    const shared = join(fixture.home, "shared-lib");
    await mkdir(shared, { recursive: true });
    // Row actions mount on hover; open the project row's More menu.
    const row = page.locator('[data-testid^="workspace-item"]').first();
    await row.waitFor({ timeout: 60_000 });
    const openMenu = async (entry) => {
      await row.hover();
      await row.getByRole("button", { name: "More" }).first().click({ timeout: 30_000 });
      const item = page.getByTestId(`project-menu-settings-${entry}`);
      await item.waitFor({ timeout: 15_000 });
      await item.click();
      const dialog = page.getByTestId("project-settings-dialog");
      await dialog.waitFor({ timeout: 15_000 });
      return dialog;
    };

    // 1. Git & worktrees opens in the dialog.
    let dialog = await openMenu("git");
    await page.getByText("Worktrees", { exact: false }).first().waitFor({ timeout: 15_000 });
    assert.equal(await page.getByTestId("project-settings-tab-git").getAttribute("data-state"), "active");
    await shot("01-git");
    await check("Git & worktrees opens from the project menu in the project settings dialog", { workspacePath: ws });
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached", timeout: 15_000 });

    // 2. Project folders shows this project's main folder and saves an added folder to this project's file.
    dialog = await openMenu("projectFolders");
    await page.getByTestId("settings-project-folders").waitFor({ timeout: 30_000 });
    await waitFor(async () => (await dialog.getByText(ws, { exact: false }).count()) > 0, "the project's main folder", 30_000);
    await dialog.getByTestId("settings-project-folders-path").fill(shared);
    await dialog.getByTestId("settings-project-folders-add").click();
    await waitFor(async () => (await dialog.getByLabel(`Remove ${shared}`).count()) > 0, "the added folder", 30_000);
    assert.equal(await page.getByTestId("project-settings-tab-projectFolders").getAttribute("data-state"), "active");
    const savedIn = (await dialog.getByText(/^Saved in /u).innerText()).replace(/^Saved in /u, "").replace(/ on the computer.*$/u, "").trim();
    const saved = JSON.parse(await readFile(savedIn, "utf8"));
    assert.ok(JSON.stringify(saved).includes(shared), `the project's folder file mentions the folder: ${savedIn}`);
    await shot("02-folders");
    await check("Project folders opens on this project and the folder is saved in that project's own file", { folder: shared, savedIn });
    await dialog.getByLabel(`Remove ${shared}`).click();
    await waitFor(async () => (await dialog.getByLabel(`Remove ${shared}`).count()) === 0, "the folder removed again", 30_000);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached", timeout: 15_000 });

    // 3. Environment opens for this project.
    dialog = await openMenu("environments");
    await page.locator('[data-testid="environments-settings"], [data-testid="environments-settings-unavailable"]').first().waitFor({ timeout: 30_000 });
    assert.equal(await page.getByTestId("project-settings-tab-environments").getAttribute("data-state"), "active");
    await shot("03-environment");
    await check("Environment opens from the project menu in the same dialog", {});
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached", timeout: 15_000 });

    // 4. Instructions & rules opens for this project and names it.
    dialog = await openMenu("instructionsRules");
    await waitFor(async () => (await dialog.getByText(/inherits from other coding agents/u).count()) > 0, "instructions for this project", 30_000);
    assert.equal(await page.getByTestId("project-settings-tab-instructionsRules").getAttribute("data-state"), "active");
    await shot("04-instructions");
    await check("Instructions & rules opens from the project menu for this project", {});
  },
});
