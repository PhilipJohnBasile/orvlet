// Clean-pro phase 5 shell evidence (council r1-shell, r2-shell): Settings open beside the one app sidebar and left through
// that sidebar, the Panels menu, the status line staying at the window bottom with the terminal open, then a narrow window
// with the labeled More menu open, Help reached inside it and through the command palette.
// Scripted fixture model only. Run: ORVLET_TEST_OUT_DIR=<dir> [ORVLET_TEST_THEME=dark] node --import tsx tests/fixtures/ui-climb-phase5-shell.mjs
import { assert, runRealApp, sendMessage } from "./trd-real-app-common.mjs";

const ANSWER = "A green build signifies a successful compilation or deployment process with no errors detected during testing or validation.";
const captured = [];
const missed = [];

await runRealApp({
  name: "ui-climb-phase5-shell",
  scope: "Source Electron app on a disposable profile: phase 5 shell screenshots (settings beside the sidebar, narrow header)",
  settings: {
    settingsSyncFirstRunPromptHandled: true,
    settingsMigrationBannerDismissed: true,
    themePreference: process.env.ORVLET_TEST_THEME === "dark" ? "orvlet-dark" : "orvlet-light",
  },
  files: { "src/example.ts": "export function greet(name: string): string {\n  return `Hello, ${name}!`;\n}\n" },
  script: [{ text: [ANSWER] }],
  async run({ app, page, check, shot }) {
    const step = async (name, fn) => {
      try {
        await fn();
        await page.waitForTimeout(700);
        await shot(name);
        captured.push(name);
      } catch (error) {
        missed.push(`${name}: ${String(error).split("\n")[0]}`);
        await page.keyboard.press("Escape").catch(() => {});
      }
    };
    const closeMenu = async () => {
      await page.keyboard.press("Escape").catch(() => {});
      await page.waitForTimeout(150);
    };
    await page.getByTestId("v4-composer-input").waitFor({ timeout: 60_000 });
    await sendMessage(page, "In one sentence, what does a green build mean?", ANSWER, 240_000);

    await step("01-task-window-bar", async () => {
      const panels = page.getByTestId("workspace-tools-menu");
      await panels.waitFor({ timeout: 15_000 });
      assert((await panels.textContent())?.trim() === "Panels", "the header pane menu is named Panels");
    });
    await step("01b-terminal-status-line-at-bottom", async () => {
      await page.getByTestId("workspace-tools-menu").click({ timeout: 15_000 });
      await page.getByTestId("workspace-tools-menu-terminal").click({ timeout: 15_000 });
      await page.getByTestId("workspace-status-bar").waitFor({ timeout: 15_000 });
      await page.waitForTimeout(1500);
      const box = await page.getByTestId("workspace-status-bar").boundingBox();
      const viewportHeight = await page.evaluate(() => window.innerHeight);
      assert(box && Math.abs(box.y + box.height - viewportHeight) < 3, `the status line sits at the window bottom (bottom ${box ? box.y + box.height : "none"} of ${viewportHeight})`);
    });
    await page.getByTestId("workspace-tools-menu").click({ timeout: 15_000 }).catch(() => {});
    await page.getByTestId("workspace-tools-menu-terminal").click({ timeout: 15_000 }).catch(() => {});
    await page.waitForTimeout(500);
    await step("02-settings-open-beside-sidebar", async () => {
      await page.getByTestId("task-settings-button").click({ timeout: 15_000 });
      await page.getByText("Back to workspace").waitFor({ timeout: 30_000 });
      await page.getByTestId("settings-page").waitFor({ timeout: 15_000 });
    });
    await step("03-settings-left-via-sidebar", async () => {
      // The one app sidebar stays usable: choosing a destination leaves Settings first.
      await page.getByTestId("sidebar-destination-rooms").click({ timeout: 15_000 });
      await page.getByTestId("rooms-view").waitFor({ timeout: 30_000 });
    });
    await step("04-back-to-the-task", async () => {
      const back = page.getByText("Back to tasks");
      if ((await back.count()) > 0) await back.first().click({ timeout: 15_000 });
      await page.locator("#sidebar").getByText("Fixture title", { exact: false }).first().click({ timeout: 15_000 });
      await page.getByTestId("v4-composer-input").waitFor({ timeout: 30_000 });
    });
    // Narrow window (< 880px header): secondary actions collapse into the labeled More menu, which holds Open in editor,
    // Terminal, Work chat and a Help sub-menu (docs, Report an issue). Help also stays in the command palette.
    await step("05-narrow-more-menu", async () => {
      await app.evaluate(({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0];
        window.__tourBounds = window.getBounds();
        window.setSize(900, 800);
      });
      await page.waitForTimeout(1200);
      await page.getByTestId("workspace-header-more-menu").click({ timeout: 15_000 });
      await page.getByTestId("workspace-header-more-terminal").waitFor({ timeout: 15_000 });
    });
    await step("05b-narrow-help-in-more-menu", async () => {
      await page.getByTestId("workspace-header-more-help").hover({ timeout: 15_000 });
      await page.getByText("Report an issue", { exact: false }).first().waitFor({ timeout: 15_000 });
    });
    await closeMenu();
    await closeMenu();
    await step("06-narrow-help-via-palette", async () => {
      await page.getByText("Command palette", { exact: true }).first().click({ timeout: 15_000 });
      await page.getByPlaceholder("Search actions, tasks, or files").waitFor({ timeout: 15_000 });
      await page.getByPlaceholder("Search actions, tasks, or files").fill("product docs");
      await page.getByText("Product docs", { exact: false }).first().waitFor({ timeout: 15_000 });
    });
    await closeMenu();
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      if (window.__tourBounds) window.setBounds(window.__tourBounds);
    });
    await check("Phase 5 shell steps", { captured, missed });
    assert(missed.length === 0, `phase 5 steps missed: ${missed.join("; ")}`);
  },
});
