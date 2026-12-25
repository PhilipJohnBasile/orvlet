// Real Electron acceptance for row 2486 (specs/terminal-workbench.md, "Shell profiles").
// Run: lane.sh app <who> -- node --import tsx tests/terminal-shell-profiles.row2486.electron.mjs
// The built desktop app (isolated HOME, --use-mock-keychain) is seeded with one shell profile. In the terminal
// panel the arrow beside New terminal lists it; choosing it starts a tab whose shell runs the profile's
// program with its arguments and environment, and the tab is labelled with the profile's name. The plain
// New terminal button still starts the default shell.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, startScriptedModel } from "./fixtures/desktop-session.mjs";

const output = process.env.ORVLET_ROW2486_OUTPUT || `/tmp/orvlet-row2486-${process.pid}`;
await mkdir(output, { recursive: true });
const report = { row: 2486, startedAt: new Date().toISOString(), checks: [], errors: [], screenshots: [] };
const check = (text) => {
  report.checks.push(text);
  console.log(`PASS ${text}`);
};
async function waitFor(read, label, timeout = 45_000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const value = await read();
    if (value) return value;
    await delay(150);
  }
  throw new Error(`Timed out: ${label}`);
}

const model = await startScriptedModel(async () => ({ text: "Fixture title" }));
let desktop;
try {
  desktop = await launchDesktop({
    modelPort: model.port,
    name: "row2486-shell-profiles",
    launchTimeoutMs: 120_000,
    watchdogMs: 400_000,
    setting: {
      terminalShellProfiles: [
        { id: "marked", name: "Marked sh", shell: "/bin/sh", args: ["-c", "echo PROFILE-$MARK-$((6*7)); exec cat"], env: { MARK: "alpha" } },
      ],
    },
  });
  const { page } = desktop;
  const shot = async (name) => {
    const path = join(output, name);
    await page.screenshot({ path });
    report.screenshots.push(path);
  };
  await page.keyboard.press("Meta+j");
  await page.locator(".xterm").first().waitFor({ timeout: 30_000 });
  await waitFor(() => page.locator('[data-testid="terminal-new-tab-profiles"]').count(), "the profile arrow beside New terminal");
  check("The New terminal button gains an arrow once a profile is saved");
  await page.locator('[data-testid="terminal-new-tab-profiles"]').click();
  await page.locator('[data-testid="terminal-new-tab-profile-marked"]').waitFor({ timeout: 10_000 });
  check("The arrow menu lists the profile by name");
  await shot("1-menu.png");
  await page.locator('[data-testid="terminal-new-tab-profile-marked"]').click();
  const screen = () => page.locator(".xterm-rows").last().innerText();
  await waitFor(async () => /PROFILE-alpha-42/u.test(await screen()), "the profile's shell output", 30_000);
  check("The new tab ran the profile's program with its arguments and environment (PROFILE-alpha-42 on screen)");
  await shot("2-profile-tab.png");
  const labels = await page.evaluate(() => [...document.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent ?? ""));
  report.tabLabels = labels;
  assert.ok(labels.some((label) => label.toLowerCase().includes("marked sh")), `a tab is labelled Marked sh: ${JSON.stringify(labels)}`);
  check("The tab is labelled with the profile's name");
  await page.locator('[data-testid="terminal-new-tab"] button').first().click();
  await waitFor(async () => (await page.locator(".xterm").count()) >= 3 || (await page.locator('[role="tab"]').count()) >= 3, "a default-shell tab", 20_000);
  await delay(1_500);
  const defaultScreen = await screen();
  assert.ok(!/PROFILE-alpha/u.test(defaultScreen), "the plain New terminal button starts the default shell, not the profile");
  check("The plain New terminal button still starts the default shell");
  await shot("3-default-tab.png");
  assert.deepEqual(desktop.pageErrors, []);
} catch (error) {
  report.errors.push(error.stack || String(error));
  if (desktop) await desktop.page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
} finally {
  if (desktop) await desktop.close();
  model.close();
  report.finishedAt = new Date().toISOString();
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
  if (report.errors.length) process.exitCode = 1;
}
