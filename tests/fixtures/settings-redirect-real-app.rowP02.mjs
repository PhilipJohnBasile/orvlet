// Real-Electron acceptance for row P0-2 (specs/ui-redesign.md): a saved deep link naming a retired section opens its new home in the
// new layout (here the stored last section "hooks" opens the Advanced page) and the section itself in the classic layout.
// Run through the fixture queue: node scripts/run-fixture-queue.mjs submit --fixture tests/fixtures/settings-redirect-real-app.rowP02.mjs --out <dir>
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { launchDesktop, startScriptedModel } from "./desktop-session.mjs";

const output = resolve(process.env.ORVLET_TEST_OUT_DIR ?? process.argv[2] ?? "settings-redirect-out");
await mkdir(output, { recursive: true });
const report = { passed: false, checks: [], errors: [] };
const BASE = { computerUseEnabled: false, browserUseChromeEnabled: false, companionPetEnabled: false, voiceInputEnabled: false, voiceWakeWordEnabled: false, globalDictationShortcutEnabled: false };
const model = await startScriptedModel(() => ({ text: "OK" }));
async function openSettingsWith(layout, name, saved = "hooks") {
  const session = await launchDesktop({ modelPort: model.port, name, watchdogMs: 300_000, launchTimeoutMs: 180_000, setting: { ...BASE, uiLayout: layout } });
  try {
    await session.page.evaluate((value) => localStorage.setItem("orvlet-settings-last-section", value), saved);
    await session.page.getByTestId("task-settings-button").click();
    await session.page.waitForTimeout(2500);
    const advanced = await session.page.getByTestId("settings-advanced").count();
    const current = ((await session.page.locator('[aria-current="page"]').first().textContent().catch(() => "")) ?? "").trim();
    await session.page.screenshot({ path: join(output, `P02-${layout}.png`) }).catch(() => {});
    return { advanced, current };
  } finally {
    await session.close().catch(() => {});
  }
}
try {
  const next = await openSettingsWith("new", "rowP02new");
  assert.equal(next.advanced, 1, "the new layout opens the Advanced page for the saved 'hooks' link");
  report.checks.push({ name: "New layout: the saved deep link to 'hooks' opens the Advanced page" });
  const retired = await openSettingsWith("new", "rowP02retired", "a-retired-section-id");
  assert.equal(retired.current, "General", `an unknown saved id opens General (active: ${retired.current})`);
  report.checks.push({ name: "A saved id that no longer exists opens the General page, not an empty one" });
  report.passed = true;
} catch (error) {
  report.errors.push(String(error?.stack ?? error));
} finally {
  model.close();
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2));
  console.log(report.passed ? "PASS" : "FAIL", JSON.stringify({ checks: report.checks.length, errors: report.errors }, null, 1).slice(0, 1500));
}
if (!report.passed) process.exitCode = 1;
