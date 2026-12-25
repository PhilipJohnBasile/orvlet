// Real-Electron acceptance for the rest of row P1-4 (specs/ui-redesign.md): the first tool request shows the tool tip once
// (dismissible), and after a relaunch of the same profile no tip returns (slash, mention or tool).
// Run through the fixture queue: node scripts/run-fixture-queue.mjs submit --worktree "$PWD" --fixture tests/fixtures/starter-tips-tool-relaunch-real-app.rowP14b.mjs --out <dir>
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, startScriptedModel } from "./desktop-session.mjs";

const output = resolve(process.env.ORVLET_TEST_OUT_DIR ?? process.argv[2] ?? "starter-tips-tool-out");
await mkdir(output, { recursive: true });
const report = { passed: false, checks: [], errors: [] };
const NEW = { uiLayout: "new", computerUseEnabled: false, browserUseChromeEnabled: false, companionPetEnabled: false, voiceInputEnabled: false, voiceWakeWordEnabled: false, globalDictationShortcutEnabled: false };
let calls = 0;
const model = await startScriptedModel((body) => {
  if (body.messages?.at(-1)?.role === "tool") return { text: ["Done."] };
  calls += 1;
  return { toolCall: { id: `call_tip_${calls}`, name: "Bash", arguments: { command: `touch tip-${calls}.txt`, description: "Needs approval" } } };
});
let first;
let second;
const askForTool = async (page, text) => {
  const composer = page.getByTestId("v4-composer-input");
  await composer.fill(text);
  await composer.press("Escape");
  await page.getByTestId("v4-composer-send").click();
  await page.getByTestId("permission-panel").waitFor({ timeout: 90_000 });
};
try {
  first = await launchDesktop({ modelPort: model.port, name: "rowP14c", watchdogMs: 500_000, launchTimeoutMs: 180_000, setting: NEW });
  const firstComposer = first.page.getByTestId("v4-composer-input");
  await firstComposer.click();
  await first.page.keyboard.type("/");
  await first.page.getByTestId("composer-tip").waitFor({ timeout: 15_000 });
  await first.page.getByTestId("composer-tip-dismiss").dispatchEvent("click");
  await first.page.keyboard.press("Escape");
  await first.page.keyboard.press("Backspace");
  await askForTool(first.page, "please run a command");
  const tip = first.page.getByTestId("composer-tip");
  await tip.waitFor({ timeout: 15_000 });
  assert.equal(await tip.getAttribute("data-tip"), "tool");
  await first.page.screenshot({ path: join(output, "P14b-01-tool-tip.png") }).catch(() => {});
  report.checks.push({ name: "The first tool request shows the tool tip", text: (await tip.innerText()).trim() });
  await first.page.getByTestId("composer-tip-dismiss").click();
  await tip.waitFor({ state: "hidden", timeout: 5_000 });
  await first.page.getByRole("button", { name: "Confirm" }).click();
  await first.page.getByTestId("permission-panel").waitFor({ state: "hidden", timeout: 60_000 });
  await askForTool(first.page, "run another command");
  await delay(1000);
  assert.equal(await first.page.getByTestId("composer-tip").count(), 0, "the tool tip does not return in the same run");
  report.checks.push({ name: "A second tool request shows no tip after dismissing" });
  await first.page.getByRole("button", { name: "Confirm" }).click();
  await first.page.getByTestId("permission-panel").waitFor({ state: "hidden", timeout: 60_000 });
  const fixture = first.fixture;
  await first.close();
  first = null;

  second = await launchDesktop({ modelPort: model.port, name: "rowP14d", reuseFixture: fixture, watchdogMs: 400_000, launchTimeoutMs: 180_000 });
  await second.page.getByTestId("v4-composer-input").waitFor({ timeout: 60_000 });
  await askForTool(second.page, "run a third command");
  await delay(1500);
  assert.equal(await second.page.getByTestId("composer-tip").count(), 0, "no tool tip after relaunch");
  await second.page.getByRole("button", { name: "Deny" }).first().click().catch(() => undefined);
  const composer = second.page.getByTestId("v4-composer-input");
  await composer.click();
  await second.page.keyboard.type("/");
  await delay(1000);
  assert.equal(await second.page.getByTestId("composer-tip").count(), 0, "no slash tip after relaunch");
  await second.page.screenshot({ path: join(output, "P14b-02-relaunch.png") }).catch(() => {});
  report.checks.push({ name: "After a relaunch of the same profile no tool or slash tip returns" });
  report.passed = true;
} catch (error) {
  report.errors.push(String(error?.stack ?? error));
  for (const s of [first, second]) if (s?.page) await s.page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
} finally {
  for (const s of [first, second]) if (s) await s.close().catch(() => {});
  model.close();
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2));
  console.log(report.passed ? "PASS" : "FAIL", JSON.stringify({ checks: report.checks.length, errors: report.errors }, null, 1).slice(0, 1500));
}
if (!report.passed) process.exitCode = 1;
