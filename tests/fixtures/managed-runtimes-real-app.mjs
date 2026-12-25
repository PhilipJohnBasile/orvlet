// Real Electron acceptance for specs/workspace-dependencies-managed-runtimes-row-1019.md.
// The source desktop app (isolated HOME/profile, --use-mock-keychain) drives Settings > Workspace
// dependencies against the REAL pinned Node.js and Python archives (nodejs.org and
// python-build-standalone), first for the Local Host (install, restart, reset) and then for a remote
// Host over an unprivileged loopback sshd with its own HOME. No model is loaded.
// Run through scripts/verify-managed-runtimes-real-app.mjs (ORVLET_ACCEPT_REMOTE=1).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";
import { connectRemoteWorkspace, remoteProcessEvidence, startRemoteWorkspace, stopRemoteWorkspace } from "./remote-workspace-acceptance-helpers.mjs";

const exec = promisify(execFile);
const fixture = await createAcpHome(1, undefined, {});
fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
const output = await mkdtemp(join(tmpdir(), "orvlet-runtimes-"));
const local = join(fixture.home, "local project");
await mkdir(local);
const settingsFile = join(fixture.home, ".orvlet/v2/setting.json");
await writeFile(
  settingsFile,
  JSON.stringify({
    desktopChromiumHardwareAccelerationEnabled: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: local, workspacePurpose: "project" }],
    recentProjects: [local],
  }),
);
const report = { directory: fixture.home, output, checks: [], errors: [], passed: false };
let desktop;
let page;
let sshd;
const check = (name, extra = {}) => {
  report.checks.push({ name, ...extra });
  console.log(`ok - ${name}`);
};
const rel = (...parts) => join("workspace-dependencies", "managed-runtimes", ...parts);

async function openDependencies() {
  const nav = page.getByRole("button", { name: "Workspace dependencies", exact: true });
  if ((await nav.count()) === 0) await page.getByTestId("task-settings-button").click();
  await nav.first().click();
  await page.getByTestId("settings-workspace-dependencies").waitFor();
  await waitFor(async () => !/Loading managed runtimes/u.test(await page.getByTestId("settings-workspace-dependencies").innerText()), "status loaded", 60_000);
}
const section = () => page.getByTestId("settings-workspace-dependencies");
const sectionText = () => section().innerText();
async function installViaUi() {
  await page.getByTestId("settings-workspace-dependencies-install").click();
  const dialog = page.getByRole("alertdialog");
  await dialog.waitFor();
  const text = await dialog.innerText();
  assert.match(text, /Node\.js 26\.12\.0/u);
  assert.match(text, /Python 3\.12\.14/u);
  // Nothing may have been installed before confirmation.
  await page.getByTestId("settings-workspace-dependencies-install-confirm").click();
  await waitFor(async () => /Installed · 26\.12\.0/u.test(await sectionText()) && /Installed · 3\.12\.14/u.test(await sectionText()), "runtimes installed", 600_000);
  return text;
}
async function resetViaUi() {
  await page.getByTestId("settings-workspace-dependencies-reset").click();
  const dialog = page.getByRole("alertdialog");
  await dialog.waitFor();
  const text = await dialog.innerText();
  await page.getByTestId("settings-workspace-dependencies-reset-confirm").click();
  await waitFor(async () => (await sectionText()).match(/Not installed/gu)?.length === 2, "runtimes reset", 120_000);
  return text;
}
async function versionsOn(root) {
  const base = join(root, rel());
  const dirs = await readdir(join(base, "versions")).catch(() => []);
  const target = await readlink(join(base, "current")).catch(() => null);
  const [n, p] = target
    ? await Promise.all([
        exec(join(base, "current", "node", "bin", "node"), ["--version"]),
        exec(join(base, "current", "python", "bin", "python3"), ["--version"]),
      ])
    : [null, null];
  return { versions: dirs.length, target: target && target.replace(/[0-9a-f-]{36}/u, "<id>"), node: n?.stdout.trim(), python: p?.stdout.trim() };
}
async function noInstall(root) {
  assert.deepEqual((await readdir(join(root, "workspace-dependencies")).catch(() => [])).filter((n) => n.startsWith("managed-runtimes")), [], "no managed runtime directory yet");
}

try {
  console.log(`Managed runtimes acceptance directory: ${fixture.home} (output ${output})`);
  desktop = await launchDesktop(fixture, "Orvlet managed runtimes acceptance");
  page = desktop.page;
  page.on("pageerror", (error) => report.errors.push(error.message));
  const localRoot = join(fixture.home, ".orvlet");

  // Local Host: untouched before consent.
  await openDependencies();
  assert.match(await sectionText(), /Not installed · pinned version 26\.12\.0/u);
  assert.match(await sectionText(), /Not installed · pinned version 3\.12\.14/u);
  await noInstall(localRoot);
  await page.screenshot({ path: join(output, "local-not-installed.png") });
  check("Local Host starts with nothing installed and shows pinned versions");

  // Cancel installs nothing.
  await page.getByTestId("settings-workspace-dependencies-install").click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("alertdialog").waitFor({ state: "hidden" });
  await noInstall(localRoot);
  check("Cancelling the confirmation downloads and installs nothing");

  const confirm = await installViaUi();
  report.localInstallConfirmation = confirm.replaceAll(fixture.home, "<home>");
  report.localInstalled = await versionsOn(localRoot);
  assert.equal(report.localInstalled.node, "v26.12.0");
  assert.equal(report.localInstalled.python, "Python 3.12.14");
  await page.screenshot({ path: join(output, "local-installed.png") });
  check("Confirmed install downloads, verifies, activates the pinned Node.js and Python on the Local Host", report.localInstalled);

  // Restart.
  await quitDesktop(desktop.app);
  desktop = await launchDesktop(fixture, "Orvlet managed runtimes acceptance restart");
  page = desktop.page;
  page.on("pageerror", (error) => report.errors.push(error.message));
  await openDependencies();
  assert.match(await sectionText(), /Installed · 26\.12\.0/u);
  assert.match(await sectionText(), /Installed · 3\.12\.14/u);
  report.localAfterRestart = await versionsOn(localRoot);
  check("After an application restart the managed runtimes are still installed and healthy", report.localAfterRestart);

  // Host child processes after restart: every live descendant of the restarted Electron main
  // process whose environment has the managed node/python bin directories first in PATH. At least
  // one must exist (the Local Host starts its agent and helper children with the resolved PATH).
  {
    const { stdout } = await exec("ps", ["-Ao", "pid=,ppid="], { maxBuffer: 32 * 1024 * 1024 });
    const children = new Map();
    for (const line of stdout.split("\n")) {
      const [pid, ppid] = line.trim().split(/\s+/u);
      if (!pid || !ppid) continue;
      if (!children.has(ppid)) children.set(ppid, []);
      children.get(ppid).push(pid);
    }
    const descendants = [];
    const queue = [String(desktop.app.process().pid)];
    while (queue.length > 0) {
      for (const child of children.get(queue.shift()) ?? []) {
        descendants.push(child);
        queue.push(child);
      }
    }
    const nodeBin = join(localRoot, rel("current", "node", "bin"));
    const pythonBin = join(localRoot, rel("current", "python", "bin"));
    const matches = [];
    for (const pid of descendants) {
      const env = await exec("ps", ["eww", "-o", "command=", "-p", pid], { maxBuffer: 8 * 1024 * 1024 }).then((r) => r.stdout, () => "");
      const path = env.match(/(?:^|\s)PATH=(\S+)/u)?.[1];
      if (!path) continue;
      const entries = path.split(":");
      const nodeAt = entries.findIndex((entry) => entry === nodeBin || entry.endsWith(rel("current", "node", "bin")));
      const pythonAt = entries.findIndex((entry) => entry === pythonBin || entry.endsWith(rel("current", "python", "bin")));
      if (nodeAt === 0 || (nodeAt >= 0 && pythonAt >= 0 && Math.max(nodeAt, pythonAt) <= 1)) {
        const command = (await exec("ps", ["-o", "command=", "-p", pid]).then((r) => r.stdout, () => "")).trim().replaceAll(fixture.home, "<home>").slice(0, 160);
        matches.push({ pid, first: entries.slice(0, 2).map((entry) => entry.replace(fixture.home, "<home>")), command });
      }
    }
    report.restartPathEvidence = { descendants: descendants.length, matches };
    assert.ok(matches.length > 0, `no descendant of the restarted app has the managed bin directories first in PATH (${descendants.length} descendants checked)`);
    check("A child process of the restarted app has the managed node/python bin directories first in PATH", { count: matches.length, matches });
  }

  await resetViaUi().then((text) => (report.localResetConfirmation = text.replaceAll(fixture.home, "<home>")));
  report.localAfterReset = await versionsOn(localRoot);
  assert.equal(report.localAfterReset.target, null);
  await page.screenshot({ path: join(output, "local-reset.png") });
  check("Reset removes the managed runtimes and returns status to Not installed", report.localAfterReset);

  // Remote Host over loopback sshd. Leave Settings first: it covers the project list.
  await page.getByTestId("settings-back-button").click();
  sshd = await startRemoteWorkspace({ output, files: { "src/a.txt": "remote\n" } });
  report.remoteIdentity = await connectRemoteWorkspace(page, sshd, fixture.home, output);
  // The new remote project asks whether to trust it (the fixture's own disposable workspace).
  const trustProject = page.getByRole("button", { name: "Trust", exact: true });
  if (await trustProject.waitFor({ timeout: 15_000 }).then(() => true, () => false)) await trustProject.click();
  // Make the remote project the active workspace, so Settings acts on its Host.
  await page.locator('[data-testid^="workspace-item-"]').filter({ hasText: "remote-clip-project" }).first().click();
  await page.waitForTimeout(2_000);
  await page.screenshot({ path: join(output, "remote-selected.png") });
  check("The real SSH dialog connects the remote workspace", report.remoteIdentity);
  await openDependencies();
  const remoteRoot = join(sshd.home, ".orvlet");
  const dirText = await sectionText();
  // Diagnostics: where the remote Host process thinks its data root is.
  {
    const { stdout } = await exec("ps", ["-Ao", "pid=,command="], { maxBuffer: 32 * 1024 * 1024 });
    const servers = stdout.split("\n").filter((line) => line.includes("orvlet-server.cjs")).map((line) => line.trim().split(/\s+/u)[0]);
    report.remoteServerEnv = [];
    for (const pid of servers) {
      const env = await exec("ps", ["eww", "-o", "command=", "-p", pid], { maxBuffer: 8 * 1024 * 1024 }).then((r) => r.stdout, () => "");
      report.remoteServerEnv.push({ pid, vars: (env.match(/\b(?:HOME|ORVLET_[A-Z_]+)=\S+/gu) ?? []).map((v) => v.replace(fixture.home, "<local-home>").replace(sshd.home, "<remote-home>")) });
    }
  }
  assert.match(dirText, /Not installed · pinned version 26\.12\.0/u);
  assert.ok(dirText.includes(remoteRoot) || dirText.includes(sshd.home), `Settings names the remote Host directory: ${dirText}`);
  await noInstall(remoteRoot);
  await installViaUi();
  report.remoteInstalled = await versionsOn(remoteRoot);
  report.localUntouchedByRemoteInstall = await versionsOn(localRoot);
  assert.equal(report.remoteInstalled.node, "v26.12.0");
  assert.equal(report.remoteInstalled.python, "Python 3.12.14");
  assert.equal(report.localUntouchedByRemoteInstall.target, null, "remote install did not touch the Local Host");
  report.remoteProcesses = await remoteProcessEvidence(sshd);
  assert.ok(report.remoteProcesses.remoteServer);
  await page.screenshot({ path: join(output, "remote-installed.png") });
  check("Settings on a remote workspace installs into the REMOTE Host's own data root, not the Local Host", { remote: report.remoteInstalled, local: report.localUntouchedByRemoteInstall, processes: report.remoteProcesses });

  await resetViaUi();
  report.remoteAfterReset = await versionsOn(remoteRoot);
  assert.equal(report.remoteAfterReset.target, null);
  check("Reset on the remote Host removes only the remote managed runtimes", report.remoteAfterReset);

  assert.deepEqual(report.errors, [], "no renderer page errors");
  report.passed = true;
} catch (error) {
  report.errors.push(error.stack ?? String(error));
  await page?.screenshot({ path: join(output, "failure.png"), fullPage: true }).catch(() => {});
  process.exitCode = 1;
} finally {
  if (desktop) await quitDesktop(desktop.app).catch(() => {});
  try {
    process.kill(-desktop?.app.process().pid, "SIGKILL");
  } catch {}
  await stopRemoteWorkspace(sshd, output);
  report.limitations =
    "Source Electron app (not a signed DMG); SSH host is this Mac (loopback sshd, separate HOME), same CPU architecture, not Linux; real public downloads, no model loaded.";
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
}
