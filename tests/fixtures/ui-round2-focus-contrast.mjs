// Council round 2 evidence the dissenter asked for: a keyboard-focus pass (Tab through the sidebar, header and composer, with the
// focused element and its computed outline recorded per stop) and a high-contrast pass (html[data-contrast="more"]).
// Scripted fixture model only. Run: ORVLET_TEST_OUT_DIR=<dir> [ORVLET_TEST_THEME=dark] node --import tsx tests/fixtures/ui-round2-focus-contrast.mjs
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assert, runRealApp, sendMessage } from "./trd-real-app-common.mjs";

const ANSWER = "A green build signifies a successful compilation or deployment process with no errors detected during testing or validation.";
const captured = [];
const missed = [];
const out = process.env.ORVLET_TEST_OUT_DIR;

await runRealApp({
  name: "ui-round2-focus-contrast",
  scope: "Source Electron app on a disposable profile: keyboard-focus and high-contrast screenshots",
  settings: {
    settingsSyncFirstRunPromptHandled: true,
    settingsMigrationBannerDismissed: true,
    themePreference: process.env.ORVLET_TEST_THEME === "dark" ? "orvlet-dark" : "orvlet-light",
  },
  files: { "src/example.ts": "export function greet(name: string): string {\n  return `Hello, ${name}!`;\n}\n" },
  script: [{ text: [ANSWER] }],
  async run({ page, check, shot }) {
    const step = async (name, fn) => {
      try {
        await fn();
        await page.waitForTimeout(500);
        await shot(name);
        captured.push(name);
      } catch (error) {
        missed.push(`${name}: ${String(error).split("\n")[0]}`);
        await page.keyboard.press("Escape").catch(() => {});
      }
    };
    const describeFocus = () => page.evaluate(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return null;
      const style = getComputedStyle(el);
      const box = el.getBoundingClientRect();
      return {
        tag: el.tagName.toLowerCase(),
        testid: el.getAttribute("data-testid"),
        label: (el.getAttribute("aria-label") || el.textContent || "").trim().replace(/\s+/gu, " ").slice(0, 48),
        role: el.getAttribute("role"),
        focusVisible: el.matches(":focus-visible"),
        outlineStyle: style.outlineStyle,
        outlineWidth: style.outlineWidth,
        outlineColor: style.outlineColor,
        boxShadow: style.boxShadow === "none" ? null : style.boxShadow.slice(0, 80),
        region: el.closest("#sidebar, aside") ? "sidebar" : el.closest("header, [data-testid^='workspace-header']") ? "header" : el.closest("[data-testid='v4-composer']") ? "composer" : "content",
        x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height),
      };
    });

    await page.getByTestId("v4-composer-input").waitFor({ timeout: 60_000 });
    await sendMessage(page, "In one sentence, what does a green build mean?", ANSWER, 240_000);

    // Keyboard focus pass: start from the top of the document and Tab through the first 44 stops.
    await page.evaluate(() => { document.activeElement?.blur?.(); window.scrollTo(0, 0); });
    const trace = [];
    const shotsAt = new Set([2, 5, 9, 14, 19, 24, 29, 34, 40]);
    for (let stop = 1; stop <= 44; stop += 1) {
      await page.keyboard.press("Tab");
      await page.waitForTimeout(120);
      const focus = await describeFocus();
      trace.push({ stop, ...focus });
      if (shotsAt.has(stop)) await step(`focus-${String(stop).padStart(2, "0")}-${focus?.region ?? "none"}`, async () => {});
    }
    await writeFile(join(out, "focus-trace.json"), JSON.stringify(trace, null, 2));
    const visible = trace.filter((entry) => entry.tag);
    const ringed = visible.filter((entry) => entry.focusVisible && ((entry.outlineStyle !== "none" && entry.outlineWidth !== "0px") || entry.boxShadow));
    await check(`keyboard focus: ${ringed.length} of ${visible.length} Tab stops show a focus ring (outline or ring shadow); the rest are listed in focus-trace.json`, { stops: visible.length, ringed: ringed.length });

    // Explicit targets with a forced keyboard-style focus: a sidebar row, a header button, a switch, a quiet turn row.
    const targets = [
      ["focus-target-sidebar-row", "[data-testid='sidebar-destination-studio']"],
      ["focus-target-header-button", "[data-testid='workspace-tools-menu']"],
      ["focus-target-quiet-row", "[data-testid='turn-brief-toggle']"],
    ];
    for (const [name, selector] of targets) {
      await step(name, async () => {
        await page.locator(selector).first().focus();
        await page.keyboard.press("Shift+Tab");
        await page.keyboard.press("Tab");
      });
    }
    await step("focus-target-switch", async () => {
      await page.getByTestId("task-settings-button").click({ timeout: 15_000 });
      await page.getByTestId("settings-page").waitFor({ timeout: 15_000 });
      await page.locator("[role='switch']").first().focus();
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Tab");
    });

    // High-contrast pass: html[data-contrast="more"] on the settings page, then the task, then the command palette.
    await page.evaluate(() => document.documentElement.setAttribute("data-contrast", "more"));
    await step("contrast-more-settings", async () => { await page.waitForTimeout(300); });
    await step("contrast-more-conversation", async () => {
      await page.getByText("Back to workspace").first().click({ timeout: 15_000 }).catch(() => {});
      await page.locator("#sidebar").getByText("Fixture title", { exact: false }).first().click({ timeout: 15_000 }).catch(() => {});
      await page.getByTestId("v4-composer-input").waitFor({ timeout: 30_000 });
    });
    await step("contrast-more-palette", async () => {
      await page.getByText("Command palette", { exact: true }).first().click({ timeout: 15_000 });
      await page.getByPlaceholder("Search actions, tasks, or files").waitFor({ timeout: 15_000 });
    });
    await page.keyboard.press("Escape").catch(() => {});
    await page.evaluate(() => document.documentElement.removeAttribute("data-contrast"));
    await check(`focus and contrast pass captured ${captured.length} screenshots`, { captured, missed });
    assert.ok(captured.length >= 8, `captured ${captured.length}: ${missed.join(" | ")}`);
  },
});
