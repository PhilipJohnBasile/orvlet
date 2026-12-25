// Real-Electron acceptance for row P1-5 (specs/ui-redesign.md): on a fresh isolated profile in the new layout the first answer is reached
// within two minutes with zero Settings visits. A scripted loopback model stands in for the model download.
// Run through the fixture queue: node scripts/run-fixture-queue.mjs submit --fixture tests/fixtures/first-run-acceptance-real-app.rowP15.mjs --out <dir>
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { launchDesktop, startScriptedModel } from "./desktop-session.mjs";

const output = resolve(process.env.ORVLET_TEST_OUT_DIR ?? process.argv[2] ?? "first-run-out");
await mkdir(output, { recursive: true });
const report = { passed: false, checks: [], errors: [], seconds: null, settingsVisits: 0 };
const FRESH = { settingsSyncFirstRunPromptHandled: false, uiLayout: "new", computerUseEnabled: false, browserUseChromeEnabled: false, companionPetEnabled: false, voiceInputEnabled: false, voiceWakeWordEnabled: false, globalDictationShortcutEnabled: false };
const ANSWER = "Here is your first answer from the scripted model.";
const model = await startScriptedModel((_text, _body, offersTools) => (offersTools ? { text: ANSWER } : { text: "Title" }));
let session;
try {
  const startedAt = Date.now();
  const executablePath = process.env.ORVLET_PACKAGED_EXECUTABLE?.trim();
  session = await launchDesktop({
    modelPort: model.port,
    name: "rowP15",
    watchdogMs: 400_000,
    launchTimeoutMs: 180_000,
    setting: FRESH,
    ...(executablePath ? { executablePath } : {}),
  });
  const page = session.page;
  const countSettingsVisits = async () => {
    // The Settings navigation (it lists "Privacy & network") is never on screen during the first run.
    report.settingsVisits += await page.getByRole("button", { name: "Privacy & network", exact: true }).count().catch(() => 0);
  };
  await page.getByTestId("welcome-card").waitFor({ timeout: 60_000 });
  await countSettingsVisits();
  await page.getByTestId("welcome-continue").click();
  await page.getByTestId("first-model-card").waitFor({ timeout: 15_000 });
  await page.getByTestId("first-model-skip").click();
  await page.getByTestId("first-model-card").waitFor({ state: "hidden", timeout: 15_000 });
  await page.screenshot({ path: join(output, "P15-01-workspace.png") }).catch(() => {});
  const composer = page.getByTestId("v4-composer-input");
  await composer.click();
  await page.keyboard.type("Say hello");
  await page.getByTestId("v4-composer-send").click();
  await page.getByText(ANSWER).first().waitFor({ timeout: 90_000 });
  report.seconds = Math.round((Date.now() - startedAt) / 1000);
  await countSettingsVisits();
  await page.screenshot({ path: join(output, "P15-02-answer.png") }).catch(() => {});
  assert.ok(report.seconds < 120, `first answer took ${report.seconds}s`);
  assert.equal(report.settingsVisits, 0, "no Settings page was shown");
  report.checks.push({ name: `A fresh profile reached a first answer in ${report.seconds}s, going Welcome, Your Mac (skipped), composer, answer, with zero Settings visits` });
  report.passed = true;
} catch (error) {
  report.errors.push(String(error?.stack ?? error));
  if (session?.page) await session.page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
} finally {
  if (session) await session.close().catch(() => {});
  model.close();
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2));
  console.log(report.passed ? "PASS" : "FAIL", JSON.stringify({ checks: report.checks.length, seconds: report.seconds, errors: report.errors }, null, 1).slice(0, 1500));
}
if (!report.passed) process.exitCode = 1;
