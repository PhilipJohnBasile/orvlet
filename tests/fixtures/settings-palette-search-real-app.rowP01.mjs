// Real-Electron acceptance for row P0-1 (specs/ui-redesign.md): Cmd+K finds settings by name, shows the current value,
// changes a switch and a choice inline, and a settings page result opens that page.
// Run through the fixture queue: node scripts/run-fixture-queue.mjs submit --fixture tests/fixtures/settings-palette-search-real-app.rowP01.mjs --out <dir>
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, startScriptedModel } from "./desktop-session.mjs";

const output = resolve(process.env.ORVLET_TEST_OUT_DIR ?? process.argv[2] ?? "settings-search-out");
await mkdir(output, { recursive: true });
const report = { passed: false, checks: [], errors: [] };
async function until(predicate, label, ms = 30_000) {
  const start = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - start > ms) throw new Error(`Timed out: ${label}`);
    await delay(200);
  }
}

const model = await startScriptedModel(() => ({ text: "OK" }));
let session;
try {
  session = await launchDesktop({
    modelPort: model.port,
    name: "rowP01",
    watchdogMs: 600_000,
    launchTimeoutMs: 180_000,
    setting: { computerUseEnabled: false, browserUseChromeEnabled: false, companionPetEnabled: false, voiceInputEnabled: false, voiceWakeWordEnabled: false, globalDictationShortcutEnabled: false },
  });
  const { page } = session;
  const shot = (name) => page.screenshot({ path: join(output, `${name}.png`) }).catch(() => {});
  const settingsFile = join(session.home, ".orvlet", "v2", "setting.json");
  const readSettings = async () => JSON.parse(await readFile(settingsFile, "utf8"));
  await page.getByTestId("task-settings-button").waitFor({ timeout: 120_000 });
  const search = async (text) => {
    await page.keyboard.press("Meta+k");
    await page.locator("[cmdk-input]").first().waitFor({ timeout: 15_000 });
    await page.locator("[cmdk-input]").first().fill(text);
  };

  // 1. A switch: found by name, shows Off, changes inline to On and is stored.
  await search("companion pet");
  const row = page.getByTestId("command-center-setting-companionPetEnabled");
  await row.waitFor({ timeout: 15_000 });
  assert.equal((await row.getByTestId("command-center-setting-value").innerText()).trim(), "Off");
  await shot("P01-01-found");
  await row.click();
  await until(async () => (await readSettings()).companionPetEnabled === true, "the switch is stored on");
  await until(async () => (await page.getByTestId("command-center-setting-companionPetEnabled").getByTestId("command-center-setting-value").innerText()).trim() === "On", "the result shows On");
  await shot("P01-02-switched");
  report.checks.push({ name: "Cmd+K finds 'Companion pet enabled', shows Off, and a click switches it on inline (stored in setting.json)" });
  await page.getByTestId("command-center-setting-companionPetEnabled").click();
  await until(async () => (await readSettings()).companionPetEnabled !== true, "the switch is stored off again");
  report.checks.push({ name: "Choosing it again switches it back off" });

  // 2. A choice: the layout switch cycles classic -> new.
  await page.locator("[cmdk-input]").first().fill("ui layout");
  const layout = page.getByTestId("command-center-setting-uiLayout");
  await layout.waitFor({ timeout: 15_000 });
  assert.equal((await layout.getByTestId("command-center-setting-value").innerText()).trim(), "classic");
  await layout.click();
  await until(async () => (await readSettings()).uiLayout === "new", "the layout choice is stored");
  report.checks.push({ name: "A choice setting ('Ui layout') shows classic and cycles to new inline" });
  // Back to the classic layout; either layout's current page for Hooks is accepted below (row P0-2 moves it to Advanced).
  await layout.click();
  await until(async () => (await readSettings()).uiLayout === "classic", "the layout choice is stored back").catch(() => undefined);

  // 3. A settings page result opens that page.
  await page.locator("[cmdk-input]").first().fill("hooks settings");
  const hooks = page.getByTestId("command-center-setting-section:hooks");
  await hooks.waitFor({ timeout: 15_000 });
  await hooks.click();
  // Hooks lives on its own page in the classic layout and on Advanced in the new layout (row P0-2); both are its current page.
  await page.getByText(/run your own commands on agent events|create a hook to run commands during task lifecycle events/iu).first().waitFor({ timeout: 30_000 });
  await shot("P01-03-page");
  report.checks.push({ name: "A settings page result ('Hooks settings') opens the Hooks page" });
  report.passed = true;
} catch (error) {
  report.errors.push(String(error?.stack ?? error));
  if (session?.page) {
    await session.page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
    report.ui = await session.page.locator("body").innerText().catch(() => "unavailable");
  }
} finally {
  if (session) await session.close().catch(() => {});
  model.close();
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2));
  console.log(report.passed ? "PASS" : "FAIL", JSON.stringify({ checks: report.checks.length, errors: report.errors }, null, 1).slice(0, 1500));
}
if (!report.passed) process.exitCode = 1;
