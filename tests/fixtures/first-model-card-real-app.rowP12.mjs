// Real-Electron acceptance for row P1-2 (specs/ui-redesign.md): on a fresh profile Continue opens "Your Mac", which reads this Mac's
// memory locally, names a recommended build with its size, and downloads it through the Orvlet Engine on one click with progress and
// Cancel. The run starts the real download, waits for progress, then cancels it (the build is not kept).
// Run through the fixture queue: node scripts/run-fixture-queue.mjs submit --fixture tests/fixtures/first-model-card-real-app.rowP12.mjs --out <dir> --timeout 900
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { launchDesktop, startScriptedModel } from "./desktop-session.mjs";

const output = resolve(process.env.ORVLET_TEST_OUT_DIR ?? process.argv[2] ?? "first-model-out");
await mkdir(output, { recursive: true });
const report = { passed: false, checks: [], errors: [] };
const FRESH = { settingsSyncFirstRunPromptHandled: false, uiLayout: "new", computerUseEnabled: false, browserUseChromeEnabled: false, companionPetEnabled: false, voiceInputEnabled: false, voiceWakeWordEnabled: false, globalDictationShortcutEnabled: false };
const model = await startScriptedModel(() => ({ text: "OK" }));
let session;
try {
  session = await launchDesktop({ modelPort: model.port, name: "rowP12", watchdogMs: 800_000, launchTimeoutMs: 180_000, setting: FRESH });
  const page = session.page;
  await page.getByTestId("welcome-continue").click();
  const card = page.getByTestId("first-model-card");
  await card.waitFor({ timeout: 30_000 });
  // The memory read is asynchronous: wait for the recommendation to replace the "could not read" sentence.
  let sentence = "";
  for (let attempt = 0; attempt < 30; attempt += 1) {
    sentence = (await page.getByTestId("first-model-sentence").innerText()).trim();
    if (sentence.startsWith("Recommended")) break;
    await new Promise((done) => setTimeout(done, 1000));
  }
  assert.match(sentence, /Recommended for this Mac: Qwen3 \S+ ?\S*, \d+\.\d GB/u, sentence);
  await page.screenshot({ path: join(output, "P12-01-recommendation.png") }).catch(() => {});
  report.checks.push({ name: "Your Mac names a recommended build with its size, from this Mac's memory", sentence });

  await page.getByTestId("first-model-get").click();
  const progress = page.getByTestId("first-model-progress");
  await progress.waitFor({ timeout: 60_000 }).catch(async (error) => {
    report.cardText = await card.innerText().catch(() => "unavailable");
    throw error;
  });
  const startedAt = Date.now();
  let percentText = "";
  while (Date.now() - startedAt < 240_000) {
    const phase = await card.getAttribute("data-phase");
    if (phase === "failed" || phase === "ready") {
      report.cardText = await card.innerText();
      throw new Error(`the download ended early in phase ${phase}: ${report.cardText.replace(/\s+/gu, " ")}`);
    }
    percentText = (await progress.innerText().catch(() => "")).trim();
    if (/Downloading… [1-9]\d*%/u.test(percentText)) break;
    await new Promise((done) => setTimeout(done, 1000));
  }
  await page.screenshot({ path: join(output, "P12-02-downloading.png") }).catch(() => {});
  assert.match(percentText, /Downloading… [1-9]\d*%/u, `progress moved: ${percentText}`);
  report.checks.push({ name: "One click starts the real download and the card shows moving progress", progress: percentText });

  await page.getByTestId("first-model-cancel").click();
  await page.locator('[data-testid="first-model-card"][data-phase="cancelled"]').waitFor({ timeout: 30_000 });
  await page.screenshot({ path: join(output, "P12-03-cancelled.png") }).catch(() => {});
  report.checks.push({ name: "Cancel stops the download and Get it is offered again" });
  assert.equal(await page.getByTestId("first-model-get").count(), 1);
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
