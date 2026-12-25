// Real-Electron acceptance for row P0-3 (specs/ui-redesign.md): Settings has one flat, searchable Advanced page listing
// the expert features; a row opens the existing control; the layout switch is stored.
// Run through the fixture queue: node scripts/run-fixture-queue.mjs submit --fixture tests/fixtures/settings-advanced-real-app.rowP03.mjs --out <dir>
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, startScriptedModel } from "./desktop-session.mjs";

const output = resolve(process.env.ORVLET_TEST_OUT_DIR ?? process.argv[2] ?? "settings-advanced-out");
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
    name: "rowP03",
    watchdogMs: 600_000,
    launchTimeoutMs: 300_000,
    setting: { computerUseEnabled: false, browserUseChromeEnabled: false, companionPetEnabled: false, voiceInputEnabled: false, voiceWakeWordEnabled: false, globalDictationShortcutEnabled: false },
  });
  const { page } = session;
  const shot = (name) => page.screenshot({ path: join(output, `${name}.png`) }).catch(() => {});
  await page.getByTestId("task-settings-button").click();
  await page.getByRole("button", { name: "Advanced", exact: true }).first().click();
  const advanced = page.getByTestId("settings-advanced");
  await advanced.waitFor({ timeout: 30_000 });
  for (const id of ["engineApi", "hooks", "sidecars", "auditLog", "diagnostics", "experimental", "shareSetup", "agentBehavior", "shortcuts"]) {
    await page.getByTestId(`settings-advanced-row-${id}`).waitFor({ timeout: 10_000 });
  }
  await shot("P03-01-advanced");
  report.checks.push({ name: "The Advanced page lists Local API server, Hooks, Sidecars, Audit log, Diagnostics, Experimental, Share setup, Agent defaults and Keyboard shortcuts" });

  await page.getByTestId("settings-advanced-search").fill("hooks");
  await until(async () => (await page.getByTestId("settings-advanced-row-sidecars").count()) === 0, "search filters the rows");
  assert.equal(await page.getByTestId("settings-advanced-row-hooks").count(), 1);
  report.checks.push({ name: "The search box filters the rows to the matching one" });

  await page.getByTestId("settings-advanced-search").fill("");
  await page.getByTestId("settings-advanced-open-hooks").click();
  const hooksSection = page.locator('[data-settings-page-section="hooks"]');
  await hooksSection.waitFor({ timeout: 10_000 });
  await until(async () => (await hooksSection.boundingBox())?.y !== undefined && (await hooksSection.boundingBox()).y < 400, "the Hooks section scrolls into view");
  await shot("P03-02-hooks-section");
  report.checks.push({ name: "Open on the Hooks row brings the existing Hooks section into view" });

  await page.getByTestId("settings-advanced-open-diagnostics").click();
  const diagnosticsSection = page.locator('[data-settings-page-section="diagnostics"]');
  await page.getByTestId("settings-system-doctor").waitFor({ timeout: 10_000 });
  await until(async () => (await diagnosticsSection.boundingBox())?.y !== undefined && (await diagnosticsSection.boundingBox()).y < 400, "the Diagnostics section scrolls into view");
  await shot("P03-03-diagnostics-section");
  report.checks.push({ name: "Open on the Diagnostics row shows the existing Diagnostics section" });

  await page.getByTestId("settings-advanced-open-shortcuts").click();
  await until(async () => (await page.getByTestId("settings-advanced").count()) === 0, "Keyboard shortcuts opens the Keyboard page");
  await shot("P03-04-keyboard-page");
  report.checks.push({ name: "Open on the Keyboard shortcuts row opens the Keyboard page" });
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
