import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { launchDesktop, startScriptedModel } from "./fixtures/desktop-session.mjs";

const output = resolve(process.env.ORVLET_TOOLBAR_WIDTH_OUTPUT || "/tmp/orvlet-toolbar-width");
const preference = process.env.ORVLET_CHAT_WIDTH_PREFERENCE || "medium";
assert.ok(["narrow", "medium", "wide"].includes(preference));
await mkdir(output, { recursive: true });
const model = await startScriptedModel((text) => ({
  text: text.includes("Toolbar second task") ? "Second toolbar reply" : "First toolbar reply",
}));
const report = {
  sourceCommit: process.env.ORVLET_SOURCE_COMMIT,
  preference,
  checks: [],
  widths: [],
  failures: [],
};
let desktop;
async function check(name, action) {
  try {
    await action();
    report.checks.push({ name, passed: true });
    console.log(`PASS ${name}`);
  } catch (error) {
    report.checks.push({ name, passed: false });
    report.failures.push({ name, error: error.stack || String(error) });
    console.log(`FAIL ${name}`);
  }
}
try {
  desktop = await launchDesktop({
    modelPort: model.port,
    extraEnv: { ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1", ORVLET_DISABLE_FOUNDATION_MODELS_BRIDGE: "1", ORVLET_DISABLE_ORVLET_ENGINE: "1", ORVLET_PURE_CPU: "1" },
    executablePath: process.env.ORVLET_PACKAGED_EXECUTABLE,
    name: `toolbar-width-${preference}`,
    setting: { appearancePreferences: { transcriptWidth: preference } },
  });
  const { page, app, home } = desktop;
  page.setDefaultTimeout(5000);
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setContentSize(1600, 900),
  );
  const toggle = page.getByRole("button", { name: "Toggle sidebar", exact: true });
  const sidebar = page.locator('[data-workspace-sidebar-panel="true"]');
  const bell = page.getByTestId("notification-center-button");
  // A disabled history button's accessible name carries its reason ("Go back. No earlier task in
  // this window."), so locate the buttons by test id rather than by an exact name.
  const back = page.getByTestId("desktop-top-nav-back");
  const forward = page.getByTestId("desktop-top-nav-forward");
  const editor = page.getByTestId("v4-composer-input");
  async function checkNativeDragLayout(state) {
    await check(`native drag layout: ${state}`, async () => {
      // CDP mouse events bypass the OS non-client hit test. A later drag rectangle can
      // swallow real clicks even when locator.click() and DOM hit testing both succeed.
      const overlaps = await page.evaluate(() => {
        const controls = [
          document.querySelector('button[aria-label="Toggle sidebar"]'),
          document.querySelector('[data-testid="desktop-top-nav-back"]'),
          document.querySelector('[data-testid="desktop-top-nav-forward"]'),
          document.querySelector('[data-testid="notification-center-button"]'),
        ];
        const dragRegions = [...document.querySelectorAll("*")].filter(
          (element) => getComputedStyle(element).getPropertyValue("-webkit-app-region") === "drag",
        );
        return controls.flatMap((control) => {
          if (!control) throw new Error("Missing toolbar control");
          const rect = control.getBoundingClientRect();
          if (!rect.width || !rect.height) throw new Error("Hidden toolbar control");
          return dragRegions.flatMap((region) => {
            if (!(control.compareDocumentPosition(region) & Node.DOCUMENT_POSITION_FOLLOWING))
              return [];
            const drag = region.getBoundingClientRect();
            if (drag.right <= rect.left || drag.left >= rect.right ||
                drag.bottom <= rect.top || drag.top >= rect.bottom) return [];
            return [{ control: control.getAttribute("aria-label"),
              controlRect: rect.toJSON(), dragRect: drag.toJSON(), region: region.outerHTML.slice(0, 300) }];
          });
        });
      });
      assert.deepEqual(overlaps, [], "a later native drag rectangle covers a toolbar hit area");
    });
  }
  for (const zoom of [1, 1.25, 1.5]) {
    await app.evaluate(({ BrowserWindow }, factor) =>
      BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(factor), zoom);
    await page.waitForTimeout(250);
    await checkNativeDragLayout(`sidebar open, zoom ${zoom}`);
    await toggle.click();
    await page.waitForFunction(() =>
      document.querySelector('[data-workspace-sidebar-panel="true"]').getBoundingClientRect().width <= 4.5);
    await checkNativeDragLayout(`sidebar closed, zoom ${zoom}`);
    await toggle.click();
    await page.waitForFunction(() =>
      document.querySelector('[data-workspace-sidebar-panel="true"]').getBoundingClientRect().width >= 264);
  }
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
  const draft = "Unsent toolbar and width acceptance draft";
  await editor.fill(draft);
  await check("sidebar pointer hide and show", async () => {
    await toggle.click();
    // The hidden macOS sidebar retains the specified 4px outer-frame inset.
    await page.waitForFunction(
      () =>
        document.querySelector('[data-workspace-sidebar-panel="true"]').getBoundingClientRect()
          .width <= 4.5,
    );
    await toggle.click();
    await page.waitForFunction(
      () =>
        document.querySelector('[data-workspace-sidebar-panel="true"]').getBoundingClientRect()
          .width >= 264,
    );
    assert.equal(await editor.innerText(), draft);
  });
  await check("notifications pointer open and close", async () => {
    await bell.click();
    await page.getByTestId("notification-center-panel").waitFor();
    await bell.click();
    await page.getByTestId("notification-center-panel").waitFor({ state: "hidden" });
    assert.equal(await editor.innerText(), draft);
  });
  await check("notifications keyboard open and Escape", async () => {
    await bell.focus();
    await page.keyboard.press("Enter");
    await page.getByTestId("notification-center-panel").waitFor();
    await page.keyboard.press("Escape");
    await page.getByTestId("notification-center-panel").waitFor({ state: "hidden" });
  });
  for (const [button, explanation] of [
    [back, "No earlier task in this window."],
    [forward, "No later task in this window."],
  ]) {
    await check(explanation, async () => {
      assert.equal(await button.isDisabled(), true);
      await button.locator("..").hover();
      await page.getByRole("tooltip").filter({ hasText: explanation }).waitFor({ timeout: 3000 });
      await page.screenshot({
        path: join(output, `${await button.getAttribute("data-testid")}-hint.png`),
      });
      await button.locator("..").focus();
      await page.getByRole("tooltip").filter({ hasText: explanation }).waitFor({ timeout: 3000 });
      await page.mouse.move(600, 100);
      await editor.focus();
    });
  }
  for (const width of [1600, 2000, 1000, 800, 1600]) {
    await check(`new-chat ${preference} width at ${width}px`, async () => {
      await app.evaluate(
        ({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0].setContentSize(width, 900),
        width,
      );
      await page.waitForTimeout(250);
      const size = await page.getByTestId("v4-composer").evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const scroll = element.closest('[data-v4-timeline-scroll="true"]').getBoundingClientRect();
        return {
          width: rect.width,
          left: rect.left,
          right: rect.right,
          available: scroll.width,
          paneLeft: scroll.left,
          paneRight: scroll.right,
        };
      });
      report.widths.push({ window: width, ...size });
      assert.ok(
        size.left >= size.paneLeft - 1 && size.right <= size.paneRight + 1,
        "composer stays inside its pane",
      );
      if (preference === "narrow") assert.ok(size.width <= 672.5, "Narrow remains capped at 42rem");
      else if (width >= 1600)
        assert.ok(size.width >= 880, "normal large panes restore the wider composer");
      assert.equal(await editor.innerText(), draft);
      await page.screenshot({ path: join(output, `chat-${preference}-${width}.png`) });
    });
  }
  await check("real task history pointer back and forward", async () => {
    await editor.fill("Toolbar first task");
    await page.getByTestId("v4-composer-send").click();
    await page
      .getByTestId("v4-timeline")
      .getByText("First toolbar reply", { exact: true })
      .waitFor();
    await page.getByTestId("v4-composer-stop").waitFor({ state: "hidden" });
    await page
      .getByRole("button", { name: /^New task/ })
      .filter({ visible: true })
      .first()
      .click();
    await page.locator('[data-v4-draft-greeting="true"]').waitFor();
    // Type on the first available draft, before a delayed restore can clear it.
    await editor.fill("Toolbar second task");
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await editor.innerText(), "Toolbar second task");
    await page.getByTestId("v4-composer-send").click();
    await page
      .getByTestId("v4-timeline")
      .getByText("Second toolbar reply", { exact: true })
      .waitFor();
    await page.waitForFunction(
      () => !document.querySelector('[data-testid="desktop-top-nav-back"]').disabled,
      undefined,
      { timeout: 5000 },
    );
    await back.click();
    await page
      .getByTestId("v4-timeline")
      .getByText("First toolbar reply", { exact: true })
      .waitFor();
    assert.equal(await forward.isEnabled(), true);
    await forward.click();
    await page
      .getByTestId("v4-timeline")
      .getByText("Second toolbar reply", { exact: true })
      .waitFor();
    await page.screenshot({ path: join(output, "history-forward.png") });
  });
  await check("saved width and runtime integrity", async () => {
    const saved = JSON.parse(await readFile(join(home, ".orvlet/v2/setting.json"), "utf8"));
    assert.equal(saved.appearancePreferences.transcriptWidth, preference);
    assert.deepEqual(desktop.pageErrors, []);
    report.modelRequests = model.requests.length;
    report.historyRequests = model.requests.filter(({ offersTools }) => offersTools).length;
    assert.ok(report.historyRequests >= 2, "history comes from real synthetic tasks");
    assert.ok(await sidebar.isVisible());
  });
} catch (error) {
  report.failures.push({ name: "launch or prerequisite", error: error.stack || String(error) });
} finally {
  if (desktop) await desktop.close();
  model.close();
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(
    JSON.stringify({ output, checks: report.checks.length, failures: report.failures }, null, 2),
  );
  if (report.failures.length) process.exitCode = 1;
}
