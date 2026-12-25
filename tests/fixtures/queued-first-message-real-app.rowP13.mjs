// Real-Electron acceptance for row P1-3 (specs/ui-redesign.md): a message sent while the first model
// downloads is queued on the Your Mac card, and when the download completes the app opens the first
// task with that message already sent and shows the answer in place. The download is a real Orvlet
// Engine download of the smallest catalog build; the chat model is the fixture's scripted provider.
// Run through the fixture queue: node scripts/run-fixture-queue.mjs submit --fixture tests/fixtures/queued-first-message-real-app.rowP13.mjs --out <dir> --timeout 900
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { launchDesktop, startScriptedModel } from "./desktop-session.mjs";

const output = resolve(process.env.ORVLET_TEST_OUT_DIR ?? process.argv[2] ?? "p13-out");
await mkdir(output, { recursive: true });
const report = { passed: false, checks: [], errors: [], phaseWhenQueued: null, settingsVisits: 0 };
const ANSWER = "Here is your first answer from the queued message.";
const FRESH = {
  settingsSyncFirstRunPromptHandled: false,
  uiLayout: "new",
  computerUseEnabled: false,
  browserUseChromeEnabled: false,
  companionPetEnabled: false,
  voiceInputEnabled: false,
  voiceWakeWordEnabled: false,
  globalDictationShortcutEnabled: false,
};
const model = await startScriptedModel((_text, _body, offersTools) => (offersTools ? { text: ANSWER } : { text: "Title" }));
let session;
try {
  session = await launchDesktop({
    modelPort: model.port,
    name: "rowP13",
    watchdogMs: 1_200_000,
    launchTimeoutMs: 240_000,
    setting: FRESH,
  });
  const page = session.page;
  await page.getByTestId("welcome-continue").click();
  const card = page.getByTestId("first-model-card");
  await card.waitFor({ timeout: 60_000 });
  await page.getByTestId("first-model-sentence").waitFor({ timeout: 30_000 });
  report.recommendation = await page.getByTestId("first-model-sentence").innerText();
  await page.getByTestId("first-model-get").click();
  const downloading = page.locator('[data-testid="first-model-card"][data-phase="downloading"]');
  await downloading.waitFor({ timeout: 90_000 });
  await page.screenshot({ path: join(output, "P13-01-downloading.png") }).catch(() => {});
  await page.getByTestId("first-model-message").fill("Say hello");
  await page.getByTestId("first-model-queue").click();
  await page.getByTestId("first-model-queued").waitFor({ timeout: 15_000 });
  report.phaseWhenQueued = await card.getAttribute("data-phase");
  assert.equal(report.phaseWhenQueued, "downloading", "the message is held while the download runs");
  await page.screenshot({ path: join(output, "P13-02-queued.png") }).catch(() => {});
  report.checks.push("A message typed while the real first-model download was running showed as queued on the Your Mac card");

  // The card submits the held message itself when the download completes; the answer appears
  // in the task the app opens, with no Settings visit and no click on Start.
  await page.getByText(ANSWER).first().waitFor({ timeout: 900_000 });
  report.settingsVisits += await page.getByRole("button", { name: "Privacy & network", exact: true }).count().catch(() => 0);
  await page.screenshot({ path: join(output, "P13-03-answer.png") }).catch(() => {});
  assert.equal(report.settingsVisits, 0, "the first answer needs no Settings visit");
  assert.equal(await page.getByText("Say hello", { exact: true }).count() > 0, true, "the task shows the queued prompt");
  report.checks.push("When the download reached ready the app opened the first task with the queued message sent and showed the scripted model's answer in place, with zero Settings visits");
  report.passed = true;
} catch (error) {
  report.errors.push(String(error?.stack ?? error));
  if (session?.page) {
    await session.page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
    report.ui = await session.page.locator("body").innerText().catch(() => "unavailable");
  }
} finally {
  if (session) {
    const home = session.home;
    await session.close().catch(() => {});
    if (home) await rm(home, { recursive: true, force: true }).catch(() => {});
  }
  model.close();
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2));
  console.log(report.passed ? "PASS" : "FAIL", JSON.stringify({ checks: report.checks.length, phase: report.phaseWhenQueued, errors: report.errors }, null, 1).slice(0, 2000));
}
if (!report.passed) process.exitCode = 1;
