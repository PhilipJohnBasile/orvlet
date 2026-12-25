import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { launchDesktop, startScriptedModel } from "./fixtures/desktop-session.mjs";

const output = resolve(process.env.ORVLET_COMPOSER_LAYOUT_OUTPUT || "/tmp/orvlet-composer-layout");
await mkdir(output, { recursive: true });
const model = await startScriptedModel(() => ({ text: "Unexpected inference request" }));
const report = {
  sourceCommit: process.env.ORVLET_SOURCE_COMMIT,
  cases: [],
  menus: [],
  failures: [],
};
let desktop;
try {
  desktop = await launchDesktop({
    modelPort: model.port,
    executablePath: process.env.ORVLET_PACKAGED_EXECUTABLE,
    name: "composer-layout",
    async beforeLaunch({ home }) {
      const path = join(home, ".orvlet/v2/provider_config.json");
      const saved = JSON.parse(await readFile(path, "utf8"));
      const modelId = "unsloth/Qwen3.5-4B-MTP-GGUF/Qwen3.5-4B-UD-Q4_K_XL.gguf";
      saved.config.providerConfigRules.providerRules[0].config.personalModelIds = [modelId];
      saved.config.defaultModelSelection.modelId = modelId;
      saved.config.providerConfigRules.providerRules[0].providerName =
        "Orvlet Engine (on this Mac)";
      saved.config.modelConfigRules.providerModelRules.push({
        providerId: "fixture",
        modelId,
        config: { optionSpecs: { reasoningLevel: { values: ["disabled", "enabled"], map: "{}" } } },
      });
      await writeFile(path, JSON.stringify(saved));
    },
  });
  const { page, app } = desktop;
  const welcome = page.getByRole("button", { name: "Start Orvlet", exact: true });
  if (await welcome.isVisible()) await welcome.click();
  const trust = page.getByRole("button", { name: "Don't trust", exact: true });
  if (await trust.isVisible()) await trust.click();
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setContentSize(1200, 900),
  );
  await page.locator(".composer-model-trigger").waitFor();
  // The thinking control is the effort-slider popover trigger (a button, not a combobox).
  await page.getByTestId("chat-thought-level-select-trigger").waitFor();
  await page.getByTestId("project-prompt-suggestions").locator("button").first().waitFor();
  const draft = "Unsent layout acceptance draft";
  await page.getByTestId("v4-composer-input").fill(draft);
  for (const colorScheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme });
    for (const fontSize of [14, 18, 20, 24]) {
      for (const width of [840, 672, 560, 420, 320, 840]) {
        await page.evaluate(
          ({ fontSize, width }) => {
            document.documentElement.style.setProperty("--ui-font-size", `${fontSize}px`);
            const composer = document.querySelector('[data-testid="v4-composer"]');
            composer.style.width = `${width}px`;
            composer.style.maxWidth = "100%";
          },
          { fontSize, width },
        );
        await page.waitForTimeout(250);
        const measurement = await page.evaluate(() => {
          const composer = document.querySelector('[data-testid="v4-composer"]');
          const toolbar = composer.querySelector("[data-composer-leading-actions]").parentElement;
          const bounds = toolbar.getBoundingClientRect();
          const controls = [...composer.querySelectorAll('button,[role="combobox"]')].filter(
            (element) => {
              for (
                let parent = element;
                parent && parent !== composer;
                parent = parent.parentElement
              ) {
                const style = getComputedStyle(parent);
                if (
                  style.display === "none" ||
                  style.visibility === "hidden" ||
                  Number(style.opacity) === 0
                )
                  return false;
              }
              return true;
            },
          );
          const problems = [];
          const targets = controls.map((element) => {
            const rect = element.getBoundingClientRect();
            const name =
              element.getAttribute("aria-label") ||
              element.textContent.trim() ||
              element.dataset.testid;
            if (rect.width < 20 || rect.height < 20)
              problems.push(`${name}: pointer target collapsed`);
            const boundary = (
              toolbar.contains(element) ? toolbar : composer
            ).getBoundingClientRect();
            if (
              rect.left < boundary.left - 1 ||
              rect.right > boundary.right + 1 ||
              rect.top < boundary.top - 1 ||
              rect.bottom > boundary.bottom + 1
            )
              problems.push(`${name}: outside composer region`);
            for (
              let parent = element.parentElement;
              parent && composer.contains(parent);
              parent = parent.parentElement
            ) {
              const style = getComputedStyle(parent),
                clip = parent.getBoundingClientRect();
              if (
                /hidden|clip|auto|scroll/.test(style.overflowX) &&
                (rect.left < clip.left - 1 || rect.right > clip.right + 1)
              )
                problems.push(`${name}: clipped horizontally`);
              if (
                /hidden|clip|auto|scroll/.test(style.overflowY) &&
                (rect.top < clip.top - 1 || rect.bottom > clip.bottom + 1)
              )
                problems.push(`${name}: clipped vertically`);
            }
            if (!element.disabled && element.getAttribute("aria-disabled") !== "true") {
              const hit = document.elementFromPoint(
                rect.left + rect.width / 2,
                rect.top + rect.height / 2,
              );
              if (!hit || !element.contains(hit))
                problems.push(`${name}: another element intercepts its center`);
            }
            return { name, x: rect.x, y: rect.y, width: rect.width, height: rect.height };
          });
          for (let a = 0; a < targets.length; a++) {
            for (let b = a + 1; b < targets.length; b++) {
              const first = targets[a],
                second = targets[b];
              const overlapX =
                Math.min(first.x + first.width, second.x + second.width) -
                Math.max(first.x, second.x);
              const overlapY =
                Math.min(first.y + first.height, second.y + second.height) -
                Math.max(first.y, second.y);
              if (overlapX > 1 && overlapY > 1)
                problems.push(`${first.name} overlaps ${second.name}`);
            }
          }
          return { bounds: { width: bounds.width, height: bounds.height }, targets, problems };
        });
        report.cases.push({ colorScheme, fontSize, width, ...measurement });
        await page.screenshot({
          path: join(output, `layout-${colorScheme}-${fontSize}-${width}.png`),
        });
        assert.deepEqual(
          measurement.problems,
          [],
          `Toolbar must remain visible and clickable at ${width}px, font ${fontSize}px`,
        );
        assert.equal(await page.getByTestId("v4-composer-input").innerText(), draft);
      }
    }
  }
  await page.evaluate(() => {
    document.documentElement.style.setProperty("--ui-font-size", "20px");
    document.querySelector('[data-testid="v4-composer"]').style.width = "320px";
  });
  await page.waitForTimeout(250);
  await page.getByRole("button", { name: "Add context", exact: true }).click();
  await page.getByRole("dialog").last().waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  report.menus.push("Add context");
  const suggestion = page.getByTestId("project-prompt-suggestions").locator("button").first();
  const originalPrompt = await suggestion.getAttribute("title");
  assert.ok(originalPrompt);
  await suggestion.click();
  assert.equal(await page.getByTestId("v4-composer-input").innerText(), originalPrompt);
  await page.getByTestId("v4-composer-input").fill(draft);
  report.completeSuggestionInserted = true;
  for (const selector of [
    "[data-testid=v4-composer] [data-composer-leading-content] button[aria-haspopup=menu]",
    ".composer-model-trigger",
    "[data-testid=v4-composer-fast-mode]",
  ]) {
    const controls = page.locator(selector);
    for (let index = 0; index < (await controls.count()); index++) {
      const trigger = controls.nth(index);
      if (!(await trigger.isVisible()) || (await trigger.isDisabled())) continue;
      const name = (await trigger.getAttribute("aria-label")) || (await trigger.innerText());
      await trigger.click();
      await page.locator('[role="menu"],[role="listbox"]').last().waitFor({ state: "visible" });
      await page.waitForFunction(
        () => document.activeElement?.closest('[role="menu"],[role="listbox"]'),
        undefined,
        { timeout: 5000 },
      );
      await page.keyboard.press("Escape");
      await page.waitForFunction(
        () =>
          getComputedStyle(document.body).pointerEvents !== "none" &&
          !document.querySelector('[role="menu"],[role="listbox"]'),
      );
      assert.equal(await page.getByTestId("v4-composer-input").innerText(), draft);
      report.menus.push(name);
    }
  }
  // The effort slider popover (the thinking control) opens and dismisses with the draft intact.
  await page.getByTestId("chat-thought-level-select-trigger").click();
  await page.getByTestId("effort-slider").waitFor({ state: "visible" });
  await page.keyboard.press("Escape");
  // The trigger hint can be the top dismissal layer after a pointer click; a second Escape
  // reaches the popover itself.
  await page
    .getByTestId("effort-slider")
    .waitFor({ state: "hidden", timeout: 2000 })
    .catch(async () => {
      await page.keyboard.press("Escape");
      await page.getByTestId("effort-slider").waitFor({ state: "hidden" });
    });
  assert.equal(await page.getByTestId("v4-composer-input").innerText(), draft);
  report.menus.push("Thinking (effort slider)");
  // Options popover (specs/composer-controls.md, "Control grouping"): the secondary controls
  // live behind one labelled Options button; opening and dismissing it by pointer and keyboard
  // leaves the draft intact and Escape returns focus to the editor.
  assert.equal(await page.getByTestId("v4-composer-fast-mode").isVisible(), false);
  await page.getByTestId("v4-composer-options").click();
  await page.getByTestId("v4-composer-options-panel").waitFor({ state: "visible" });
  assert.equal(await page.getByTestId("v4-composer-fast-mode").isVisible(), true);
  assert.equal(await page.getByTestId("v4-composer-input").innerText(), draft);
  // Let the popover's fade-in finish so the evidence screenshot shows the settled surface.
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(output, "options-open.png") });
  // A nested control menu (the processing-tier Select) still opens from inside Options.
  await page.getByTestId("v4-composer-fast-mode").click();
  await page.locator('[role="listbox"]').last().waitFor({ state: "visible" });
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector('[role="listbox"]'));
  assert.equal(await page.getByTestId("v4-composer-input").innerText(), draft);
  report.menus.push("Processing tier (in Options)");
  await page.keyboard.press("Escape");
  await page.getByTestId("v4-composer-options-panel").waitFor({ state: "hidden" });
  assert.equal(
    await page
      .getByTestId("v4-composer-input")
      .evaluate((element) => element === document.activeElement),
    true,
  );
  assert.equal(await page.getByTestId("v4-composer-input").innerText(), draft);
  await page.getByTestId("v4-composer-options").focus();
  await page.keyboard.press("Enter");
  await page.getByTestId("v4-composer-options-panel").waitFor({ state: "visible" });
  await page.keyboard.press("Escape");
  await page.getByTestId("v4-composer-options-panel").waitFor({ state: "hidden" });
  assert.equal(await page.getByTestId("v4-composer-input").innerText(), draft);
  report.optionsPopover = true;
  // A short window (2026-12-13 Electron pass: at 1280x820 the panel's top was at y = -88 and its
  // first rows could not be reached): the panel stays inside the window and scrolls, and its first
  // row is reachable by scrolling back to the top.
  await page.evaluate(() => {
    document.documentElement.style.setProperty("--ui-font-size", "14px");
    document.querySelector('[data-testid="v4-composer"]').style.removeProperty("width");
  });
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setContentSize(1280, 560),
  );
  await page.waitForTimeout(400);
  await page.getByTestId("v4-composer-options").click();
  await page.getByTestId("v4-composer-options-panel").waitFor({ state: "visible" });
  await page.waitForTimeout(400);
  const shortWindow = await page.getByTestId("v4-composer-options-panel").evaluate((panel) => {
    const rect = panel.getBoundingClientRect();
    panel.scrollTop = panel.scrollHeight;
    const scrolledToEnd = panel.scrollTop;
    panel.scrollTop = 0;
    const heading = [...panel.querySelectorAll("span")].find(
      (element) => element.textContent === "Task options",
    );
    const headingRect = heading?.getBoundingClientRect();
    return {
      top: rect.top,
      bottom: rect.bottom,
      viewportHeight: window.innerHeight,
      clientHeight: panel.clientHeight,
      scrollHeight: panel.scrollHeight,
      scrolledToEnd,
      overflowY: getComputedStyle(panel).overflowY,
      headingVisible: Boolean(
        headingRect && headingRect.top >= rect.top - 1 && headingRect.bottom <= rect.bottom + 1,
      ),
    };
  });
  report.optionsShortWindow = shortWindow;
  await page.screenshot({ path: join(output, "options-short-window.png") });
  assert.ok(shortWindow.top >= 0, `Options top ${shortWindow.top} stays inside the window`);
  assert.ok(
    shortWindow.bottom <= shortWindow.viewportHeight,
    `Options bottom ${shortWindow.bottom} stays inside the window`,
  );
  assert.equal(shortWindow.overflowY, "auto");
  if (shortWindow.scrollHeight > shortWindow.clientHeight + 1)
    assert.ok(shortWindow.scrolledToEnd > 0, "Options rows scroll inside the panel");
  assert.ok(shortWindow.headingVisible, "the first Options row is reachable at the top");
  await page.keyboard.press("Escape");
  await page.getByTestId("v4-composer-options-panel").waitFor({ state: "hidden" });
  assert.equal(await page.getByTestId("v4-composer-input").innerText(), draft);
  await page.locator(".composer-model-trigger").focus();
  await page.keyboard.press("Enter");
  await page.getByRole("menu").last().waitFor();
  await page.keyboard.press("Escape");
  await page.waitForFunction(
    () =>
      getComputedStyle(document.body).pointerEvents !== "none" &&
      !document.querySelector('[role="menu"]'),
  );
  await page.getByTestId("v4-composer-input").waitFor();
  assert.equal(
    await page
      .getByTestId("v4-composer-input")
      .evaluate((element) => element === document.activeElement),
    true,
  );
  assert.equal(await page.getByTestId("v4-composer-input").innerText(), draft);
  assert.equal(
    model.requests.length,
    0,
    "Layout and menu checks must not send a draft to inference",
  );
  assert.deepEqual(desktop.pageErrors, []);
  report.keyboardModelMenu = true;
  report.unsentDraftPreserved = true;
} catch (error) {
  report.failures.push(error.stack || String(error));
  if (desktop?.page && !desktop.page.isClosed()) {
    report.failureState = await desktop.page.evaluate(() => ({
      focus: {
        tag: document.activeElement?.tagName,
        role: document.activeElement?.getAttribute("role"),
        name: document.activeElement?.getAttribute("aria-label"),
      },
      bodyPointerEvents: getComputedStyle(document.body).pointerEvents,
      popups: [...document.querySelectorAll('[role="menu"],[role="listbox"],[role="dialog"]')].map(
        (element) => ({
          role: element.getAttribute("role"),
          state: element.getAttribute("data-state"),
          text: element.textContent.slice(0, 300),
          visibility: getComputedStyle(element).visibility,
        }),
      ),
    }));
    await desktop.page.screenshot({ path: join(output, "failure.png") });
  }
  process.exitCode = 1;
} finally {
  if (desktop) await desktop.close();
  model.close();
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(
    JSON.stringify(
      { output, cases: report.cases.length, menus: report.menus, failures: report.failures },
      null,
      2,
    ),
  );
}
