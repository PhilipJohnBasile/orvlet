// Real-Electron acceptance for row P1-1 (specs/ui-redesign.md): a fresh profile in the new layout shows one Welcome card
// with the privacy sentence and one primary action, Get started (the other first-run routes wait under More options);
// Escape records the first-run flag and shows the empty workspace; a profile that already recorded the flag never sees
// the card again; Get started also records it.
// Run through the fixture queue: node scripts/run-fixture-queue.mjs submit --fixture tests/fixtures/welcome-card-real-app.rowP11.mjs --out <dir>
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, startScriptedModel } from "./desktop-session.mjs";

const output = resolve(process.env.ORVLET_TEST_OUT_DIR ?? process.argv[2] ?? "welcome-card-out");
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
const FRESH = { settingsSyncFirstRunPromptHandled: false, uiLayout: "new", computerUseEnabled: false, browserUseChromeEnabled: false, companionPetEnabled: false, voiceInputEnabled: false, voiceWakeWordEnabled: false, globalDictationShortcutEnabled: false };
const model = await startScriptedModel(() => ({ text: "OK" }));
let first;
let second;
let third;
try {
  // 1. Fresh profile: one card, privacy sentence; Escape records the flag and shows the workspace.
  first = await launchDesktop({ modelPort: model.port, name: "rowP11a", watchdogMs: 400_000, launchTimeoutMs: 180_000, setting: FRESH });
  const settingsFile = join(first.home, ".orvlet", "v2", "setting.json");
  const readSettings = async () => JSON.parse(await readFile(settingsFile, "utf8"));
  const card = first.page.getByTestId("welcome-card");
  await card.waitFor({ timeout: 60_000 });
  const privacy = (await first.page.getByTestId("welcome-privacy-line").innerText()).trim();
  assert.equal(
    privacy,
    "Orvlet runs on this Mac. Your chats and files stay on it until you add a cloud model or turn on a connection yourself. There is no telemetry.",
  );
  assert.equal(await first.page.getByTestId("welcome-continue").count(), 1);
  assert.equal((await first.page.getByTestId("welcome-continue").innerText()).trim(), "Get started");
  assert.equal(await first.page.getByTestId("welcome-import").count(), 0, "the other routes stay under More options");
  assert.equal(await first.page.getByText("Choose models and providers in Settings").count(), 0, "the old tip is gone");
  await first.page.screenshot({ path: join(output, "P11-01-card.png") }).catch(() => {});
  report.checks.push({ name: "A fresh profile in the new layout shows one Welcome card with the privacy sentence and Get started, the other routes under More options, and no 'Choose models in Settings' tip", privacy });
  await first.page.keyboard.press("Escape");
  await card.waitFor({ state: "hidden", timeout: 15_000 });
  await until(async () => (await readSettings()).settingsSyncFirstRunPromptHandled === true, "Escape records the first-run flag");
  await first.page.getByTestId("v4-composer-input").waitFor({ timeout: 15_000 });
  await first.page.screenshot({ path: join(output, "P11-02-workspace.png") }).catch(() => {});
  report.checks.push({ name: "Escape records settingsSyncFirstRunPromptHandled and shows the empty workspace" });
  const fixture = first.fixture;
  await first.close();
  first = null;

  // 2. The same profile never shows the card again.
  second = await launchDesktop({ modelPort: model.port, name: "rowP11b", reuseFixture: fixture, watchdogMs: 300_000, launchTimeoutMs: 180_000 });
  await delay(3000);
  assert.equal(await second.page.getByTestId("welcome-card").count(), 0, "no card on the next launch");
  report.checks.push({ name: "A profile that recorded the flag does not show the card again" });
  await second.close();
  second = null;

  // 3. Get started records the flag too.
  third = await launchDesktop({ modelPort: model.port, name: "rowP11c", watchdogMs: 300_000, launchTimeoutMs: 180_000, setting: FRESH });
  await third.page.getByTestId("welcome-card").waitFor({ timeout: 60_000 });
  await third.page.getByTestId("welcome-continue").click();
  // Get started leads to the "Your Mac" step (row P1-2); skipping it closes the first run.
  await third.page.getByTestId("first-model-card").waitFor({ timeout: 15_000 });
  await third.page.screenshot({ path: join(output, "P11-03-your-mac.png") }).catch(() => {});
  await third.page.getByTestId("first-model-skip").click();
  await third.page.getByTestId("first-model-card").waitFor({ state: "hidden", timeout: 15_000 });
  const thirdSettings = JSON.parse(await readFile(join(third.home, ".orvlet", "v2", "setting.json"), "utf8"));
  await until(async () => JSON.parse(await readFile(join(third.home, ".orvlet", "v2", "setting.json"), "utf8")).settingsSyncFirstRunPromptHandled === true, "Get started records the flag");
  assert.ok(thirdSettings);
  report.checks.push({ name: "Get started opens the Your Mac step; Skip for now closes it and records the flag" });
  report.passed = true;
} catch (error) {
  report.errors.push(String(error?.stack ?? error));
  for (const s of [first, second, third]) if (s?.page) await s.page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
} finally {
  for (const s of [first, second, third]) if (s) await s.close().catch(() => {});
  model.close();
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2));
  console.log(report.passed ? "PASS" : "FAIL", JSON.stringify({ checks: report.checks.length, errors: report.errors }, null, 1).slice(0, 1500));
}
if (!report.passed) process.exitCode = 1;
