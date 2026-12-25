import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { access, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");
const exec = promisify(execFile);
const fixture = await createAcpHome(1);
const directory = fixture.home,
  cwd = fixture.workspace;
const report = {
  directory,
  scope:
    "Actual source Electron Conflict preview controls through the workspace Host and real Git merge-tree in disposable storage; no model or synthetic Git adapter",
  checks: [],
  errors: [],
};
const logs = [];
const git = async (...args) =>
  (
    await exec("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd,
      timeout: 15_000,
      env: {
        ...fixture.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "Preview UI Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Preview UI Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
    })
  ).stdout.trim();
await git("init", "-q", "-b", "main");
await git("config", "user.name", "Preview UI Fixture");
await git("config", "user.email", "fixture@example.invalid");
await git("config", "commit.gpgsign", "false");
await writeFile(join(cwd, "same.txt"), "base\nsecond\nthird\n");
await git("add", ".");
await git("commit", "-qm", "Base");
await git("switch", "-qc", "conflicting");
await writeFile(join(cwd, "same.txt"), "incoming\nsecond\nthird\n");
await git("add", ".");
await git("commit", "-qm", "Incoming");
await git("switch", "-q", "main");
await writeFile(join(cwd, "same.txt"), "current\nsecond\nthird\n");
await git("add", ".");
await git("commit", "-qm", "Current");
await git("switch", "-qc", "clean");
await writeFile(join(cwd, "target-only.txt"), "addition\n");
await git("add", ".");
await git("commit", "-qm", "Clean addition");
await git("switch", "-q", "main");
await git("update-ref", "refs/remotes/origin/conflicting", "conflicting");
await writeFile(join(cwd, "staged.txt"), "keep staged\n");
await git("add", "staged.txt");
await writeFile(join(cwd, "same.txt"), "keep unstaged\n");
await writeFile(join(cwd, "untracked.txt"), "keep private\n");
const head = await git("rev-parse", "HEAD"),
  conflict = await git("rev-parse", "conflicting"),
  clean = await git("rev-parse", "clean");
await writeFile(
  join(directory, ".orvlet/v2/setting.json"),
  JSON.stringify({
    chromiumHardwareAcceleration: false, settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: cwd, workspacePurpose: "project" }],
    recentProjects: [cwd],
  }),
);
async function inventory() {
  const hash = createHash("sha256");
  async function visit(path) {
    for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const absolute = join(path, entry.name);
      hash.update(absolute.slice(cwd.length));
      if (entry.isDirectory()) await visit(absolute);
      else hash.update(await readFile(absolute));
    }
  }
  await visit(cwd);
  return hash.digest("hex");
}
let app, page, pid;
function kill() {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}
const watchdog = setTimeout(kill, 180_000);
process.once("exit", kill);
try {
  app = await _electron.launch({
    executablePath: require("electron"),
    args: [
      "--use-mock-keychain",
      "--disable-gpu",
      join(root, "packages/desktop/out/main/index.js"),
    ],
    env: {
      ...fixture.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      ORVLET_DESKTOP_HOME_DIR: directory,
      ORVLET_DESKTOP_USER_DATA_DIR: join(directory, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(directory, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet conflict preview acceptance ${process.pid}`,
      ORVLET_HOME: join(directory, ".orvlet"),
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    },
    timeout: 45_000,
  });
  pid = app.process().pid;
  app.process().stdout.on("data", (data) => logs.push(String(data)));
  app.process().stderr.on("data", (data) => logs.push(String(data)));
  page = await app.firstWindow();
  page.on("pageerror", (error) => report.errors.push(error.message));
  page.on("console", (message) => logs.push(`renderer:${message.type()}: ${message.text()}\n`));
  await page.getByTestId("v4-composer-input").waitFor({ timeout: 45_000 });
  await page.getByRole("button", { name: "Switch Git branch", exact: true }).first().click();
  await page.getByRole("button", { name: "Git Graph", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Git Graph", exact: true });
  await dialog.getByRole("button", { name: "Conflict preview", exact: true }).click();
  const pane = dialog.getByRole("region", { name: "Target branch conflict preview", exact: true });
  const target = pane.getByLabel("Target branch", { exact: true });
  await target.waitFor();
  assert.ok((await pane.innerText()).includes(head));
  await target.selectOption("refs/heads/clean");
  let before = await inventory();
  await pane.getByRole("button", { name: "Compute conflict preview", exact: true }).click();
  await pane.locator('[data-preview-status="clean"]').waitFor();
  assert.ok((await pane.innerText()).includes(clean));
  assert.equal(await inventory(), before);
  report.checks.push({
    name: "Actual clean target result shows exact HEAD/target commits and preserves all original repository/worktree bytes despite dirty checkout",
    passed: true,
  });
  await target.selectOption("refs/remotes/origin/conflicting");
  before = await inventory();
  await pane.getByRole("button", { name: "Compute conflict preview", exact: true }).click();
  await pane.locator('[data-preview-status="conflicts"]').waitFor();
  assert.equal(await pane.getByRole("list", { name: "Conflicting paths" }).innerText(), "same.txt");
  assert.ok((await pane.innerText()).includes(conflict));
  assert.equal(await inventory(), before);
  await pane.getByText("Git merge details", { exact: true }).click();
  assert.ok((await pane.innerText()).includes("CONFLICT"));
  await page.screenshot({ path: join(directory, "conflict-preview.png"), fullPage: true });
  report.checks.push({
    name: "Remote-tracking target reports a real content conflict with Git details, preserving index/objects/refs and dirty files",
    passed: true,
  });
  await git("update-ref", "refs/remotes/origin/conflicting", head);
  before = await inventory();
  await pane.getByRole("button", { name: "Compute conflict preview", exact: true }).click();
  await pane.locator('[data-preview-status="stale"]').waitFor();
  assert.equal(await inventory(), before);
  report.checks.push({
    name: "External target movement after selection produces a stale outcome without presenting the old result as current",
    passed: true,
  });
  await pane.getByRole("button", { name: "Refresh targets", exact: true }).click();
  await target.selectOption("refs/heads/conflicting");
  const marker = join(cwd, "helper-must-not-run");
  await git("config", "merge.custom.driver", `touch '${marker}'`);
  before = await inventory();
  await pane.getByRole("button", { name: "Compute conflict preview", exact: true }).click();
  await pane.locator('[data-preview-status="unsupported"]').waitFor();
  assert.ok((await pane.innerText()).includes("custom merge driver"));
  await assert.rejects(access(marker), { code: "ENOENT" });
  assert.equal(await inventory(), before);
  await page.screenshot({
    path: join(directory, "conflict-preview-unsupported.png"),
    fullPage: true,
  });
  report.checks.push({
    name: "Configured external merge helper is refused visibly and never executes; no checkout or original object mutation",
    passed: true,
  });
  assert.deepEqual(report.errors, []);
  console.log("Conflict preview joined UI:", report.checks.length, "passed");
} catch (error) {
  report.errors.push(error.stack ?? String(error));
  if (page)
    await page.screenshot({ path: join(directory, "failure.png"), fullPage: true }).catch(() => {});
  process.exitCode = 1;
} finally {
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
  await writeFile(join(directory, "desktop.log"), logs.join(""));
  await app?.close().catch(() => {});
  kill();
  clearTimeout(watchdog);
  process.removeListener("exit", kill);
  console.log("Receipt:", join(directory, "receipt.json"));
}
