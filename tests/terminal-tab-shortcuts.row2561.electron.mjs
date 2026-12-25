// Real Electron acceptance for row 2561 (specs/terminal-workbench.md, "Tab shortcuts and reordering").
// Run: lane.sh app <who> -- node --import tsx tests/terminal-tab-shortcuts.row2561.electron.mjs
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, startScriptedModel } from "./fixtures/desktop-session.mjs";

const output = process.env.ORVLET_ROW2561_OUTPUT || `/tmp/orvlet-row2561-${process.pid}`;
await mkdir(output, { recursive: true });
const report = { row: 2561, checks: [], errors: [] };
const check = (text) => { report.checks.push(text); console.log(`PASS ${text}`); };
const model = await startScriptedModel(async () => ({ text: "Fixture title" }));
let desktop;
try {
  desktop = await launchDesktop({ modelPort: model.port, name: "row2561-tab-shortcuts", launchTimeoutMs: 120_000, watchdogMs: 300_000 });
  const { page } = desktop;
  await page.keyboard.press("Meta+j");
  await page.locator(".xterm").first().waitFor({ timeout: 30_000 });
  const tabs = () => page.locator('[data-testid="terminal"] [role="tab"]');
  const activeIndex = () => page.evaluate(() => [...document.querySelectorAll('[data-testid="terminal"] [role="tab"]')].findIndex((tab) => tab.getAttribute("data-state") === "active"));
  await page.locator(".xterm-helper-textarea").first().focus();
  await page.keyboard.press("Control+Shift+T");
  await page.keyboard.press("Control+Shift+T");
  const deadline = Date.now() + 20_000;
  while ((await tabs().count()) < 3 && Date.now() < deadline) await delay(200);
  assert.equal(await tabs().count(), 3, "Ctrl+Shift+T opened tabs while typing in a terminal");
  check("Ctrl+Shift+T opens a terminal tab from inside a terminal");
  await page.keyboard.press("Control+1");
  await delay(300);
  assert.equal(await activeIndex(), 0);
  await page.keyboard.press("Control+Tab");
  await delay(300);
  assert.equal(await activeIndex(), 1);
  await page.keyboard.press("Control+Shift+Tab");
  await delay(300);
  assert.equal(await activeIndex(), 0);
  await page.keyboard.press("Control+9");
  await delay(300);
  assert.equal(await activeIndex(), 2);
  check("Ctrl+Tab, Ctrl+Shift+Tab, Ctrl+1 and Ctrl+9 switch tabs while a terminal has the keyboard");
  const before = await tabs().allInnerTexts();
  await tabs().nth(0).dragTo(tabs().nth(2));
  await delay(500);
  const after = await tabs().allInnerTexts();
  report.tabOrder = { before, after };
  assert.notDeepEqual(after, before, `tab order changed: ${JSON.stringify({ before, after })}`);
  check("Dragging a tab onto another reorders them");
  await page.screenshot({ path: join(output, "tabs.png") });
  await page.keyboard.press("Control+Shift+W");
  await delay(600);
  assert.equal(await tabs().count(), 2);
  check("Ctrl+Shift+W closes the active tab");
  assert.deepEqual(desktop.pageErrors, []);
} catch (error) {
  report.errors.push(error.stack || String(error));
  if (desktop) await desktop.page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
} finally {
  if (desktop) await desktop.close();
  model.close();
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2));
  if (report.errors.length) { console.error(report.errors.join("\n")); process.exitCode = 1; }
}
