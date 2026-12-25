// Actual Electron/Host presentation checks with isolated data and a scripted local provider.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { launchDesktop, startScriptedModel } from "./fixtures/desktop-session.mjs";

const output = process.env.ORVLET_TURN_DETAILS_OUTPUT || "/tmp/orvlet-turn-details";
await mkdir(output, { recursive: true });
const claim = "Build validation is complete (12 checks passed).";
const plain = "Hello. How can I help?";
const model = await startScriptedModel((text, _body, offersTools) => ({
  text: offersTools ? (text.includes("Plain reply fixture") ? plain : claim) : "Review summary",
}));
const report = { checks: [], errors: [], screenshots: [] };
let desktop;
try {
  desktop = await launchDesktop({
    modelPort: model.port,
    executablePath: process.env.ORVLET_PACKAGED_EXECUTABLE,
    name: "turn-details",
  });
  const { page, app } = desktop;
  const send = async (text, answer) => {
    await page.getByTestId("v4-composer-input").fill(text);
    await page.getByTestId("v4-composer-send").click();
    await page.getByTestId("v4-timeline").getByText(answer, { exact: true }).first().waitFor();
    await page.getByTestId("v4-composer-stop").waitFor({ state: "hidden" });
  };
  await send("Report earlier build validation without executing anything.", claim);
  const card = page.getByTestId("task-walkthrough-card");
  const toggle = card.getByRole("button", { name: /Activity & checks/ });
  await card.getByTestId("task-walkthrough-no-evidence").waitFor();
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  assert.equal(await page.getByTestId("turn-brief-toggle").getAttribute("aria-expanded"), "false");
  assert.equal(await page.getByTestId("turn-brief-controls").isVisible(), false);
  assert.doesNotMatch(await card.innerText(), /No file changes|no commands run|not backed by/);
  report.checks.push(
    "Unverified report stays visible in a compact closed disclosure; summary controls start hidden",
  );
  await toggle.focus();
  await page.keyboard.press("Enter");
  const view = card.getByTestId("task-walkthrough-view");
  await view.waitFor();
  assert.equal(await view.locator('[data-verdict="no-evidence"]').count(), 1);
  assert.match(await view.innerText(), /Earlier replies and checks run elsewhere are not included/);
  assert.doesNotMatch(
    await view.innerText(),
    /No commands|No file changes|Tests: not run|Lint: not run/,
  );
  await card.getByTestId("task-walkthrough-copy").waitFor();
  await card.getByTestId("task-walkthrough-refresh").click();
  await view.locator('[data-verdict="no-evidence"]').waitFor();
  report.checks.push(
    "Keyboard expansion exposes scoped claim evidence, omits empty sections, retains refresh and export",
  );
  await page.getByTestId("turn-brief-toggle").click();
  await page.getByRole("button", { name: "Generate brief", exact: true }).waitFor();
  await page.getByRole("combobox", { name: "Model for turn brief" }).waitFor();
  assert.equal(
    await page
      .getByRole("checkbox", { name: "Automatically brief future turns in this task" })
      .isChecked(),
    false,
  );
  assert.equal(
    model.requests.filter(({ text }) =>
      text.includes("summarizing what the assistant actually did"),
    ).length,
    0,
  );
  report.checks.push(
    "Opening either disclosure makes no summary request and preserves default-off preference",
  );
  for (const width of [800, 1600]) {
    await app.evaluate(
      ({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0].setContentSize(width, 900),
      width,
    );
    for (const theme of ["dark", "light"]) {
      await page.evaluate((theme) => {
        document.documentElement.classList.remove("theme-orvlet-light", "theme-orvlet-dark");
        document.documentElement.classList.add(`theme-orvlet-${theme}`);
      }, theme);
      await card.scrollIntoViewIfNeeded();
      const bounds = await card.evaluate((element) => ({
        width: element.clientWidth,
        content: element.scrollWidth,
      }));
      assert.ok(
        bounds.content <= bounds.width + 1,
        `No horizontal overflow at ${width}px/${theme}`,
      );
      const path = join(output, `expanded-${width}-${theme}.png`);
      await page.screenshot({ path });
      report.screenshots.push(path);
    }
  }
  report.checks.push("Expanded layout fits narrow and wide windows with both theme styles");
  await toggle.click();
  await page.getByTestId("turn-brief-toggle").click();
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  assert.equal(await page.getByTestId("turn-brief-toggle").getAttribute("aria-expanded"), "false");
  await page.getByTestId("turn-brief-controls").waitFor({ state: "hidden" });
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(output, "collapsed.png") });
  await send("Plain reply fixture", plain);
  await page.waitForTimeout(500);
  assert.equal(await page.getByTestId("task-walkthrough-card").count(), 0);
  assert.equal(
    await page.getByTestId("turn-brief-toggle").last().getAttribute("aria-expanded"),
    "false",
  );
  assert.deepEqual(desktop.pageErrors, []);
  report.checks.push(
    "Ordinary conversation shows no empty walkthrough and the next summary remains closed",
  );
} catch (error) {
  report.errors.push(error.stack || String(error));
  if (desktop) await desktop.page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
} finally {
  if (desktop) await desktop.close();
  model.close();
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
  if (report.errors.length) process.exitCode = 1;
}
