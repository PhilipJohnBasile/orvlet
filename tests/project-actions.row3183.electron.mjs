// Real Electron acceptance for ledger row 3183 (repository action file and workspace overrides,
// specs/project-environments.md "Repository actions and workspace overrides").
//   node --import tsx tests/project-actions.row3183.electron.mjs
// A repository commits `.orvlet/environment.toml` with two run-on-settle actions. Its Git worktree is added as a nested project
// with `orvlet project add`. In the worktree's Settings → Environments the exact file is enabled, one repository action is replaced
// by the workspace's own command and the other is hidden here. The replaced action runs from the Environment panel with the
// workspace command, and Settle in the worktree's menu runs only the workspace's action.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { startProjectCliSession } from "./fixtures/project-cli-session.mjs";

const exec = promisify(execFile);
const output = process.env.ORVLET_TEST_OUT_DIR || `/tmp/orvlet-row3183-${process.pid}`;
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = async (cwd, ...args) => (await exec("git", args, { cwd, env: gitEnv })).stdout.trim();
const exists = (path) => access(path).then(() => true, () => false);
const FILE = `version = 1
[[actions]]
name = "Marker"
command = "echo repo > repo-marker.txt"
icon = "run"
run_on_settle = true

[[actions]]
name = "Cleanup"
command = "echo hidden > hidden-marker.txt"
run_on_settle = true
`;

let worktree;
const session = await startProjectCliSession({
  name: "row3183",
  rows: [3183],
  output,
  beforeLaunch: async (fixture) => {
    const repo = await realpath(fixture.workspace);
    worktree = join(await realpath(fixture.home), "alpha-worktree");
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "user.name", "Fixture");
    await git(repo, "config", "user.email", "fixture@example.invalid");
    await git(repo, "config", "commit.gpgsign", "false");
    await mkdir(join(repo, ".orvlet"), { recursive: true });
    await writeFile(join(repo, ".orvlet", "environment.toml"), FILE);
    await writeFile(join(repo, "a.txt"), "a\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-qm", "Add the environment file");
    await git(repo, "worktree", "add", "-q", "-b", "feature/alpha", worktree);
  },
});
const { page, cli, item, settingsSwitch, check, shot, waitFor, report, desktop } = session;
try {
  // Row 3194: Settings > Keyboard > Rules saves a rule that binds Alt+Shift+F9 to the project action "marker".
  await page.getByTestId("task-settings-button").filter({ visible: true }).first().click({ timeout: 60_000 });
  await page.getByRole("button", { name: "Keyboard", exact: true }).first().click({ timeout: 30_000 });
  const rulesBox = page.getByTestId("settings-shortcut-rules-json");
  await rulesBox.waitFor({ timeout: 30_000 });
  await rulesBox.fill('[{"key":"Alt+Shift+F9","command":"script.marker.run"}]');
  await page.getByTestId("settings-shortcut-rules-save").click();
  await waitFor(async () => /1 rule active/u.test(await page.getByTestId("settings-shortcut-rules-count").innerText()), "the rule is active", 15_000);
  await shot(page, "3194-1-rule.png");
  await page.getByText("Back to workspace", { exact: true }).click();
  await settingsSwitch(true);
  const added = await cli(["project", "add", worktree]);
  assert.equal(added.code, 0, added.stderr);
  const wt = added.stdout;
  await item(wt).waitFor({ timeout: 30_000 });
  await item(wt).click();
  check("The worktree of the committed repository was added as a project and selected");

  // Settings → Environments of the worktree: enable the exact file.
  await item(wt).hover();
  await item(wt).getByRole("button", { name: "More" }).first().click({ timeout: 30_000 });
  await page.getByTestId("project-menu-settings-environments").click();
  const dialog = page.getByTestId("project-settings-dialog");
  await dialog.waitFor({ timeout: 30_000 });
  const settings = page.getByTestId("environments-settings");
  await settings.waitFor({ timeout: 30_000 });
  assert.ok(await settings.getByTestId("workspace-action-edit-marker").count(), "the repository's Marker action is listed");
  assert.match(await settings.innerText(), /From the repository/u);
  await settings.getByTestId("environments-review").click();
  const trust = page.getByTestId("environment-trust-dialog");
  await trust.waitFor({ timeout: 15_000 });
  await trust.getByTestId("environment-trust-enable").click();
  await waitFor(async () => (await settings.getByTestId("environments-disable").count()) === 1, "the environment enabled", 30_000);
  check("The repository's environment file was listed with its two actions marked as coming from the repository, and enabled");

  // Override Marker, hide Cleanup.
  await settings.getByTestId("workspace-action-edit-marker").click();
  const form = settings.getByTestId("workspace-action-form");
  await form.getByLabel("Action command").fill("echo workspace > workspace-marker.txt");
  await form.getByTestId("workspace-action-save").click();
  await waitFor(async () => /From this workspace/u.test(await settings.innerText()), "override saved", 20_000);
  await settings.getByTestId("workspace-action-remove-cleanup").click();
  await waitFor(async () => (await settings.getByTestId("workspace-action-edit-cleanup").count()) === 0, "Cleanup hidden", 20_000);
  assert.match(await settings.innerText(), /Cleanup \(hidden here\)/u);
  await shot(page, "3183-1-overrides.png");
  const stored = JSON.parse(await readFile(join(session.home, ".orvlet", "workspace-actions-v1.json"), "utf8"));
  const entries = Object.values(stored.workspaces)[0].actions;
  assert.deepEqual(entries.map((entry) => [entry.name, entry.command ?? null, entry.hidden === true]), [["Cleanup", null, true], ["Marker", "echo workspace > workspace-marker.txt", false]].sort((a, b) => entries.findIndex((e) => e.name === a[0]) - entries.findIndex((e) => e.name === b[0])));
  check("Marker was overridden with the workspace's own command and Cleanup was hidden here; the list is kept by the Host, not the repository");
  assert.equal(await exists(join(worktree, ".orvlet", "environment.toml")), true);
  assert.equal(await readFile(join(worktree, ".orvlet", "environment.toml"), "utf8"), FILE, "the repository file is unchanged");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached", timeout: 15_000 });

  // The Environment panel offers the merged list; the workspace command runs.
  // The window can fall back to the other open project after the dialog closes; select the worktree again.
  await item(wt).click();
  const folderTrust = page.getByRole("button", { name: "Trust", exact: true });
  if (await folderTrust.waitFor({ state: "visible", timeout: 5_000 }).then(() => true, () => false)) await folderTrust.click();
  await page.getByTestId("environment-panel-button").click();
  const panel = page.getByTestId("environment-panel");
  await panel.waitFor({ timeout: 30_000 });
  const trustFolder = panel.getByTestId("environment-panel-trust-folder");
  if ((await trustFolder.count()) > 0 && (await trustFolder.isEnabled())) {
    await trustFolder.click();
    await waitFor(async () => (await panel.getByTestId("environment-panel-trust-folder").count()) === 0, "the folder trusted", 30_000);
  }
  assert.equal(await panel.getByTestId("environment-panel-action-cleanup").count(), 0, "the hidden action is not offered");
  await panel.getByTestId("environment-panel-action-marker").click();
  await waitFor(() => exists(join(worktree, "workspace-marker.txt")), "the workspace command ran", 30_000);
  assert.equal(await exists(join(worktree, "repo-marker.txt")), false, "the repository's command did not run");
  await shot(page, "3183-2-panel.png");
  check("The Environment panel offers the merged list (Cleanup is not shown); running Marker ran the workspace command, not the repository's");
  await rm(join(worktree, "workspace-marker.txt"), { force: true });

  // Row 3194: the rule saved at the start fires from the keyboard.
  await page.keyboard.press("Escape");
  await item(wt).click();
  await page.keyboard.press("Alt+Shift+F9");
  await waitFor(() => exists(join(worktree, "workspace-marker.txt")), "the keyboard rule ran the Marker action", 30_000);
  await shot(page, "3194-2-ran.png");
  check("Row 3194: the rule script.marker.run bound Alt+Shift+F9 and the key ran the workspace's Marker action");
  await rm(join(worktree, "workspace-marker.txt"), { force: true });

  // Settle: run-on-settle starts only the merged run-on-settle actions.
  await item(wt).hover();
  await item(wt).getByRole("button", { name: "More" }).first().click({ timeout: 30_000 });
  const settleItem = page.getByTestId("workspace-worktree-settle");
  await settleItem.waitFor({ state: "attached", timeout: 15_000 });
  // The project menu is taller than the window; activate the item through the DOM so it needs no scrolling.
  await settleItem.evaluate((node) => node.dispatchEvent(new PointerEvent("pointerup", { bubbles: true })) && node.click());
  await waitFor(() => exists(join(worktree, "workspace-marker.txt")), "run-on-settle ran the workspace action", 60_000);
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  assert.equal(await exists(join(worktree, "repo-marker.txt")), false, "the replaced repository command did not run on settle");
  assert.equal(await exists(join(worktree, "hidden-marker.txt")), false, "the hidden action did not run on settle");
  await shot(page, "3183-3-settled.png");
  check("Settle in the worktree's menu started the run-on-settle actions of the merged list: the workspace's Marker ran; the replaced repository command and the hidden action did not");
  assert.deepEqual(desktop.pageErrors, []);
} catch (error) {
  report.errors.push(error.stack || String(error));
  report.errors.push(`diagnostic: shortcutRulesText present in setting.json = ${(await readFile(join(session.home, ".orvlet", "v2", "setting.json"), "utf8").catch(() => "")).includes("shortcutRulesText")}`);
  await page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
} finally {
  await session.finish();
}
