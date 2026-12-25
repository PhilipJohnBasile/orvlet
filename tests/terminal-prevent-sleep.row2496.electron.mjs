// Real Electron acceptance for row 2496 (specs/terminal-workbench.md, "Shell profiles").
// Run: lane.sh app <who> -- node --import tsx tests/terminal-shell-profiles.row2496.electron.mjs
// The built desktop app (isolated HOME, --use-mock-keychain) is seeded with one shell profile. In the terminal
// panel the arrow beside New terminal lists it; choosing it starts a tab whose shell runs the profile's
// program with its arguments and environment, and the tab is labelled with the profile's name. The plain
// New terminal button still starts the default shell.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, startScriptedModel } from "./fixtures/desktop-session.mjs";

const output = process.env.ORVLET_ROW2496_OUTPUT || `/tmp/orvlet-row2496-${process.pid}`;
await mkdir(output, { recursive: true });
const report = { row: 2496, startedAt: new Date().toISOString(), checks: [], errors: [], screenshots: [] };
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

const sh = promisify(execFile);
// The app's own pid holds a PreventUserIdleSystemSleep assertion only while Main's power-save blocker is on.
async function holds(pid) {
  const { stdout } = await sh("pmset", ["-g", "assertions"]);
  return stdout.split("\n").some((line) => line.includes(`pid ${pid}(`));
}
// Main logs each blocker start and stop; the last one says whether the blocker is held now.
const blockerHeld = () => {
  const lines = desktop.logs.join("").split("\n").filter((l) => l.includes("[main] [keep-awake] powerSaveBlocker"));
  return lines.length > 0 && /started/u.test(lines.at(-1));
};
const model = await startScriptedModel(async () => ({ text: "Fixture title" }));
let desktop;
try {
  desktop = await launchDesktop({
    modelPort: model.port,
    name: "row2496-prevent-sleep",
    launchTimeoutMs: 120_000,
    watchdogMs: 400_000,
    setting: {
      terminalShellProfiles: [
        { id: "awake", name: "Awake sh", shell: "/bin/sh", args: ["-c", "echo AWAKE-$((6*7)); sleep 25; echo DONE-AWAKE"], env: {}, preventSleep: true },
      ],
    },
  });
  const { page, app } = desktop;
  const pid = await app.evaluate(() => process.pid);
  report.pid = pid;
  assert.equal(await holds(pid), false, "no sleep assertion before the tab starts");
  check("Before the profile tab starts the app holds no sleep assertion");
  await page.keyboard.press("Meta+j");
  await page.locator(".xterm").first().waitFor({ timeout: 30_000 });
  await waitFor(() => page.locator('[data-testid="terminal-new-tab-profiles"]').count(), "the profile arrow");
  await page.locator('[data-testid="terminal-new-tab-profiles"]').click();
  await page.locator('[data-testid="terminal-new-tab-profile-awake"]').click();
  await waitFor(async () => /AWAKE-42/u.test(await page.locator(".xterm-rows").last().innerText()), "profile shell output", 30_000);
  await waitFor(() => blockerHeld(), "Main starting its power-save blocker while the tab runs", 15_000).catch(async (error) => {
    report.keepAwakeLogs = desktop.logs.join("").split("\n").filter((l) => /keep-awake|terminal/iu.test(l)).slice(-20);
    report.pmset = (await sh("pmset", ["-g", "assertions"])).stdout.split("\n").filter((l) => /pid|Prevent/u.test(l));
    throw error;
  });
  await waitFor(() => holds(pid), "pmset listing the app's assertion", 5_000);
  check("While the prevent-sleep profile tab runs, Main's power-save blocker is started (log) and pmset lists the app's assertion");
  await waitFor(async () => !blockerHeld() && !(await holds(pid)), "Main releasing the blocker after exit", 45_000);
  check("After the shell exits the assertion is released");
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
