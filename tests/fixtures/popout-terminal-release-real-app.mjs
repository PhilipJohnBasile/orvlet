// Real desktop acceptance for a popped-out terminal (row 1390, specs/side-pane-popout-v153-row-1390.md):
// pop the side-pane terminal out from its tab's context menu, run a command in the child window, close
// the native child (the terminal returns docked and its shell survives), pop it out again, then close
// the tab while popped out: the child closes and the shell process ends exactly once.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, startScriptedModel } from "./desktop-session.mjs";

const base = realpathSync(await mkdtemp(join(tmpdir(), "orvlet-popout-")));
const report = { base, checks: [], passed: false };
const repo = join(base, "proj");
await mkdir(repo);
const model = await startScriptedModel(() => undefined);
const s = await launchDesktop({ modelPort: model.port, workspaces: [repo], name: "popout" });
const { page, app } = s;
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until(predicate, label, ms = 20_000) {
  const start = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - start > ms) throw new Error(`Timed out: ${label}`);
    await delay(200);
  }
}
const terminalText = (target) => target.locator(".xterm-rows").first().innerText().catch(() => "");
// zsh discards typeahead while its line editor starts, so type only once a prompt is shown.
async function typeInTerminal(target, text) {
  await until(async () => /[%$#]\s*$/mu.test(await terminalText(target)), "shell prompt", 20_000);
  await delay(300);
  await target.locator(".xterm-helper-textarea").first().focus();
  await target.keyboard.type(text, { delay: 10 });
  await target.keyboard.press("Enter");
}
try {
  await page.getByTestId("v4-composer-input").click();
  await page.keyboard.type("hello");
  await page.keyboard.press("Enter");
  await delay(3000);
  await page.getByTestId("side-pane-toggle").click();
  // The side pane's Tools landing opens a terminal tab in the side pane. The workbench toolbar's
  // "Terminal" (first in document order) opens the bottom panel instead, which has no side-pane tab.
  await page.getByTestId("workbench-tools-landing").getByRole("button", { name: "Terminal", exact: true }).click();
  await page.locator(".xterm-rows").first().waitFor({ timeout: 30_000 });
  await typeInTerminal(page, "echo SHELLPID=$$");
  const pidText = await until(async () => /SHELLPID=(\d+)/u.exec(await terminalText(page)), "shell pid");
  const shellPid = Number(pidText[1]);
  report.shellPid = shellPid;
  assert.ok(alive(shellPid));

  report.step = "pop out";
  const windowsBefore = app.windows().length;
  // The terminal tab trigger (its title is the shell name, not "Terminal").
  const trigger = page.locator("[role=tab][data-side-pane-tab-id*=terminal]").first();
  report.tabIds = await page.locator("[role=tab][data-side-pane-tab-id]").evaluateAll((els) => els.map((e) => e.getAttribute("data-side-pane-tab-id")));
  await trigger.click({ button: "right" });
  await page.getByTestId("side-pane-pop-out").click();
  const child = await until(() => app.windows().find((w) => w !== page && !w.isClosed()), "child window");
  assert.equal(app.windows().length, windowsBefore + 1);
  await child.locator(".xterm-rows").first().waitFor({ timeout: 15_000 });
  await typeInTerminal(child, "echo POPPED-$((6*7))");
  await until(async () => (await terminalText(child)).includes("POPPED-42"), "command output in the popped-out terminal");
  await child.screenshot({ path: join(base, "child.png") });
  report.checks.push("1390: Pop Out moved the live terminal into a native child window; a command typed there ran in the same shell");

  report.step = "native close";
  // A real native close: BrowserWindow.close() has the same effect as the window's close button
  // (the child's beforeunload runs before its document is destroyed). Playwright's page.close()
  // skips beforeunload by default, which no user path does.
  const childWindow = await app.browserWindow(child);
  await childWindow.evaluate((win) => win.close());
  await until(() => app.windows().length === windowsBefore, "child window closed");
  await page.locator(".xterm-rows").first().waitFor({ timeout: 15_000 });
  assert.ok(alive(shellPid), "closing the native child keeps the shell");
  await typeInTerminal(page, "echo DOCKED-$((7*7))");
  await until(async () => (await terminalText(page)).includes("DOCKED-49"), "docked terminal still accepts input");
  report.checks.push("1390: closing the native child returned the same terminal to the side pane; the shell kept running and accepted input");

  report.step = "close tab while popped out";
  await trigger.click({ button: "right" });
  await page.getByTestId("side-pane-pop-out").click();
  const child2 = await until(() => app.windows().find((w) => w !== page && !w.isClosed()), "second child window");
  await child2.locator(".xterm-rows").first().waitFor({ timeout: 15_000 });
  const closeTab = page.locator("[data-side-pane-tab-close*=terminal]").first();
  if (await closeTab.count()) await closeTab.click();
  else {
    await trigger.click({ button: "right" });
    await page.getByRole("menuitem", { name: /^Close( tab)?$/u }).first().click();
  }
  await until(() => app.windows().length === windowsBefore, "child closed with its tab");
  await until(() => !alive(shellPid), "shell process ended", 15_000);
  report.checks.push("1390: closing the tab while popped out closed the child window and ended the terminal's shell process");
  assert.deepEqual(s.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  await page.screenshot({ path: join(base, "failure.png") }).catch(() => {});
  throw error;
} finally {
  await s.close();
  model.close();
  await writeFile(join(base, "receipt.json"), JSON.stringify(report, null, 2));
  console.log("RECEIPT", join(base, "receipt.json"), JSON.stringify(report, null, 1));
}
if (!report.passed) process.exitCode = 1;
