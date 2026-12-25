// Real-Electron acceptance for row P1-4 (specs/ui-redesign.md): three starter prompts on an empty first task, picking one fills
// the composer; the `/` and `@` tips appear once, can be dismissed and never return after a relaunch.
// Run through the fixture queue: node scripts/run-fixture-queue.mjs submit --fixture tests/fixtures/starter-prompts-tips-real-app.rowP14.mjs --out <dir>
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, startScriptedModel } from "./desktop-session.mjs";

const output = resolve(process.env.ORVLET_TEST_OUT_DIR ?? process.argv[2] ?? "starter-prompts-out");
await mkdir(output, { recursive: true });
const report = { passed: false, checks: [], errors: [] };
// The first session closes while the Bash approval is still pending, so its task is running: the product then asks
// "quit while tasks run?" with a native dialog that Playwright cannot answer (specs/desktop-windows.md §5), and the
// quit waited forever. This profile opts out of that confirmation; the quit guard itself is not under test here.
const NEW = { uiLayout: "new", confirmQuitWhileRunning: false, computerUseEnabled: false, browserUseChromeEnabled: false, companionPetEnabled: false, voiceInputEnabled: false, voiceWakeWordEnabled: false, globalDictationShortcutEnabled: false };
// A message containing "run it" makes the model ask for a Bash call, which opens the permission panel (the first tool request).
const model = await startScriptedModel((_text, body, offersTools) => {
  if (!offersTools) return { text: "Title" };
  const messages = body.messages ?? [];
  const last = JSON.stringify(messages.at(-1)?.content ?? "");
  if (messages.at(-1)?.role === "tool") return { text: "done" };
  return last.includes("run it") ? { toolCall: { id: "call_tip", name: "Bash", arguments: { command: "echo tip > tip.txt", description: "Write a file" } } } : { text: "OK" };
});
let first;
let second;
try {
  first = await launchDesktop({ modelPort: model.port, name: "rowP14a", watchdogMs: 400_000, launchTimeoutMs: 180_000, setting: NEW });
  const page = first.page;
  const starters = page.getByTestId("project-prompt-suggestions");
  await starters.waitFor({ timeout: 60_000 });
  const text = (await starters.innerText()).trim();
  // Capability starters (specs/prompt-suggestions.md): on the desktop with a local workspace the
  // several-models starter appears; the generic ones fill what is left of the four chips. There is no
  // design starter, because a draft refuses /design until a task exists.
  assert.ok(text.includes("Ask several models and compare"), `several-models starter in: ${text}`);
  assert.ok(!text.includes("Design a screen or slide deck"), `no design starter in: ${text}`);
  await page.screenshot({ path: join(output, "P14-01-starters.png") }).catch(() => {});
  report.checks.push({ name: "Capability starter prompts appear on an empty first task in the new layout", text });
  await starters.getByRole("button", { name: /Ask several models and compare/u }).click();
  const composer = page.getByTestId("v4-composer-input");
  await delay(500);
  assert.ok((await composer.innerText()).includes("/council"), "picking a starter fills the composer with its text only");
  report.checks.push({ name: "Choosing a starter fills the composer" });

  await composer.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("/");
  const tip = page.getByTestId("composer-tip");
  await tip.waitFor({ timeout: 15_000 });
  assert.equal(await tip.getAttribute("data-tip"), "slash");
  await page.screenshot({ path: join(output, "P14-02-slash-tip.png") }).catch(() => {});
  report.checks.push({ name: "The first '/' shows the slash tip" });
  // The slash menu opens over the tip: close it first.
  await page.keyboard.press("Escape");
  await page.getByTestId("composer-tip-dismiss").click();
  await tip.waitFor({ state: "hidden", timeout: 5000 });
  await page.keyboard.press("Escape");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("/");
  await delay(1000);
  assert.equal(await page.getByTestId("composer-tip").count(), 0, "the slash tip does not return");
  await page.keyboard.press("Escape");
  await composer.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("@");
  await page.getByTestId("composer-tip").waitFor({ timeout: 15_000 });
  assert.equal(await page.getByTestId("composer-tip").getAttribute("data-tip"), "mention");
  report.checks.push({ name: "After dismissing, '/' shows nothing again; the first '@' shows the mention tip" });
  // The first tool request shows the tool tip once.
  await page.keyboard.press("Escape");
  await composer.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("please run it");
  await page.getByTestId("v4-composer-send").click();
  await page.getByTestId("permission-panel").waitFor({ timeout: 60_000 });
  const toolTip = page.getByTestId("composer-tip");
  await toolTip.waitFor({ timeout: 15_000 });
  assert.equal(await toolTip.getAttribute("data-tip"), "tool");
  await page.screenshot({ path: join(output, "P14-03-tool-tip.png") }).catch(() => {});
  report.checks.push({ name: "The first tool request (permission panel) shows the tool tip" });
  const fixture = first.fixture;
  await first.close();
  first = null;

  // Tips never return after a relaunch of the same profile.
  second = await launchDesktop({ modelPort: model.port, name: "rowP14b", reuseFixture: fixture, watchdogMs: 300_000, launchTimeoutMs: 180_000 });
  const again = second.page.getByTestId("v4-composer-input");
  await again.click();
  await second.page.keyboard.type("/");
  await new Promise((done) => setTimeout(done, 1500));
  assert.equal(await second.page.getByTestId("composer-tip").count(), 0, "no slash tip after a relaunch");
  await second.page.keyboard.press("Escape");
  await second.page.keyboard.press("ControlOrMeta+a");
  await second.page.keyboard.press("Backspace");
  await second.page.keyboard.type("@");
  await new Promise((done) => setTimeout(done, 1500));
  assert.equal(await second.page.getByTestId("composer-tip").count(), 0, "no mention tip after a relaunch");
  report.checks.push({ name: "After a relaunch of the same profile neither the slash nor the mention tip returns" });
  report.passed = true;
} catch (error) {
  report.errors.push(String(error?.stack ?? error));
  if (first?.page) await first.page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
} finally {
  for (const s of [first, second]) if (s) await s.close().catch(() => {});
  model.close();
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2));
  console.log(report.passed ? "PASS" : "FAIL", JSON.stringify({ checks: report.checks.length, errors: report.errors }, null, 1).slice(0, 1500));
}
if (!report.passed) process.exitCode = 1;
