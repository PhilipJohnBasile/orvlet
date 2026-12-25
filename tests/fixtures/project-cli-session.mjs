// Shared session of the project, theme, open and agent-tool acceptance runs (specs/project-theme-cli.md): the real desktop
// app in an isolated HOME and profile with a scripted model, the built CLI bundle, and the receipt.
import { spawn, execFileSync } from "node:child_process";
import { access, mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CLI_BUNDLE } from "../../apps/orvlet-cli/packages/cli/test/headless-harness.ts";
import { launchDesktop, startScriptedModel } from "./desktop-session.mjs";

export async function startProjectCliSession({ name, rows, output, beforeLaunch }) {
  await mkdir(output, { recursive: true });
  const report = { rows, startedAt: new Date().toISOString(), checks: [], commands: [], errors: [], screenshots: [] };
  const check = (text) => {
    report.checks.push(text);
    console.log(`PASS ${text}`);
  };
  const shot = async (page, file) => {
    const path = join(output, file);
    await page.screenshot({ path });
    report.screenshots.push(path);
  };
  async function waitFor(read, label, timeout = 30_000) {
    const until = Date.now() + timeout;
    while (Date.now() < until) {
      const value = await read();
      if (value) return value;
      await delay(150);
    }
    throw new Error(`Timed out: ${label}`);
  }
  const model = await startScriptedModel(() => ({ text: "Fixture reply." }));
  const desktop = await launchDesktop({
    modelPort: model.port,
    name,
    launchTimeoutMs: 120_000,
    watchdogMs: 1_200_000,
    // A folder the Command line page may use, and a file in the other candidate folder that must never be replaced.
    beforeLaunch: async (fixture) => {
      await mkdir(join(fixture.home, ".local", "bin"), { recursive: true });
      await mkdir(join(fixture.home, "bin"), { recursive: true });
      await writeFile(join(fixture.home, "bin", "orvlet"), "#!/bin/sh\necho somebody elses tool\n", { mode: 0o755 });
      if (beforeLaunch) await beforeLaunch(fixture);
    },
  });
  const { page, home, fixture } = desktop;
  const main = await realpath(fixture.workspace);
  const bridgeFile = join(home, "electron-profile", "mcp-bridge", "bridge.json");
  const settingsDir = join(home, ".orvlet", "v2");
  const cli = (args, { cwd = main, env = {}, bridge = true } = {}) =>
    new Promise((resolve, reject) => {
      const argv = [CLI_BUNDLE, ...args, ...(bridge ? ["--bridge-file", bridgeFile] : [])];
      const child = spawn(process.execPath, argv, { cwd, env: { ...fixture.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (data) => (stdout += String(data)));
      child.stderr.on("data", (data) => (stderr += String(data)));
      const timer = setTimeout(() => child.kill("SIGKILL"), 90_000);
      child.once("error", reject);
      child.once("exit", (code) => {
        clearTimeout(timer);
        const result = { code, stdout: stdout.trim(), stderr: stderr.trim() };
        report.commands.push({ args: args.map((arg) => arg.replace(home, "$HOME")), code, stdout: result.stdout.replaceAll(home, "$HOME"), stderr: result.stderr.replaceAll(home, "$HOME") });
        resolve(result);
      });
    });
  const item = (path) => page.getByTestId(`workspace-item-${path}`);
  /** Opens a Settings page or section: its rail item when listed, else through the "All settings" index. */
  const gotoSection = async (sectionId) => {
    const nav = page.getByTestId(`settings-section-nav-${sectionId}`);
    const indexOpen = page.getByTestId("settings-index-open");
    if (!(await nav.count()) && !(await indexOpen.count())) {
      await page.getByTestId("task-settings-button").filter({ visible: true }).first().click();
      await nav.or(indexOpen).first().waitFor({ timeout: 60_000 }).catch(() => {});
      await delay(500);
    }
    if (!(await nav.count()) && !(await indexOpen.count())) {
      // A section page is already open: its rail lists capabilities only; the pages sit behind "Settings have moved".
      // A reload forgets the remembered capability section, so Settings opens on its pages again.
      await page.getByTestId("settings-back-button").click().catch(() => undefined);
      await page.reload();
      await page.getByTestId("v4-composer-input").waitFor({ timeout: 60_000 });
      await page.getByTestId("task-settings-button").filter({ visible: true }).first().click();
      await nav.or(indexOpen).first().waitFor({ timeout: 30_000 }).catch(() => {});
    }
    if (await nav.count()) {
      await nav.scrollIntoViewIfNeeded().catch(() => {});
      await nav.click();
    } else {
      await indexOpen.click();
      const row = page.getByTestId(`settings-index-row-${sectionId}`);
      await row.waitFor({ timeout: 30_000 });
      await row.scrollIntoViewIfNeeded();
      await row.click();
    }
  };
  const settingsSwitch = async (on) => {
    await gotoSection("mcp");
    const toggle = page.getByTestId("settings-mcp-bridge-enabled");
    await toggle.waitFor();
    if ((await toggle.getAttribute("aria-checked")) !== String(on)) await toggle.click();
    if (on) await waitFor(() => access(bridgeFile).then(() => true, () => false), "bridge file");
    else await waitFor(() => access(bridgeFile).then(() => false, () => true), "bridge file removed");
    await page.getByTestId("settings-back-button").click();
    await page.getByTestId("v4-composer-input").waitFor();
  };
  /** Writes the receipt and stops everything this run started. */
  const finish = async () => {
    await desktop.close();
    try {
      execFileSync("pkill", ["-f", `--user-data-dir=${home}/electron-profile`], { stdio: "ignore" });
    } catch {
      // Nothing left to stop.
    }
    model.close();
    report.finishedAt = new Date().toISOString();
    const text = JSON.stringify(report, null, 2).replaceAll(home, "$HOME");
    await writeFile(join(output, "receipt.json"), `${text}\n`);
    console.log(text);
    if (report.errors.length) process.exitCode = 1;
  };
  /** `mainId`: the id the app gives the fixture project (the path as the app opened it, which can be a symlinked form of `main`). */
  const mainId = fixture.workspace;
  return { mainId, gotoSection, desktop, app: desktop.app, page, home, fixture, main, bridgeFile, settingsDir, cli, item, settingsSwitch, check, shot, waitFor, report, finish };
}
