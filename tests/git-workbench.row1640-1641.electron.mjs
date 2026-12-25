// Real Electron acceptance for ledger rows 1640 (`orvlet git`, specs/git-cli-open.md) and 1641
// (Git tags, specs/git-tags.md).
//
// Run from the repository root after the CLI packages, `node scripts/build-desktop-agent-cli.mjs`
// and `pnpm --filter ./packages/desktop build:no-runtime-assets`:
//   node --import tsx tests/git-workbench.row1640-1641.electron.mjs
//
// The real desktop app (isolated HOME and profile, `--use-mock-keychain`, a scripted model on
// 127.0.0.1 that is never asked anything here) has a disposable Git repository open as its project.
// Its only remote is a local bare repository in the same disposable folder. Settings → MCP → Use
// Orvlet from other apps is turned on through the real Settings switch; the built CLI bundle runs
// `orvlet git …` from the repository and the views open in the existing window. Tags are created,
// refused, pushed (to the bare remote only) and deleted through the real Git workbench UI.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { access, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { CLI_BUNDLE } from "../apps/orvlet-cli/packages/cli/test/headless-harness.ts";
import { launchDesktop, startScriptedModel } from "./fixtures/desktop-session.mjs";
import { openMcpServers } from "./fixtures/open-mcp-servers.mjs";
import "./fixtures/app-tree-guard.mjs";

const exec = promisify(execFile);
const output = process.env.ORVLET_ROW1640_OUTPUT || `/tmp/orvlet-row1640-1641-${process.pid}`;
await mkdir(output, { recursive: true });
const report = { rows: [1640, 1641], startedAt: new Date().toISOString(), checks: [], measurements: {}, errors: [], screenshots: [] };
const check = (text) => {
  report.checks.push(text);
  console.log(`PASS ${text}`);
};
const shot = async (page, name) => {
  const path = join(output, name);
  await page.screenshot({ path });
  report.screenshots.push(path);
};
async function waitFor(read, label, timeout = 30_000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const value = await read();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`Timed out: ${label}`);
}
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = async (cwd, ...args) => (await exec("git", args, { cwd, env: gitEnv })).stdout.trim();

const model = await startScriptedModel(() => ({ text: "Fixture reply." }));
let desktop;
let repo;
let remote;
try {
  desktop = await launchDesktop({
    modelPort: model.port,
    name: "row1640-git",
    launchTimeoutMs: 120_000,
    watchdogMs: 600_000,
    beforeLaunch: async (fixture) => {
      repo = fixture.workspace;
      remote = join(fixture.home, "remote.git");
      await exec("git", ["init", "-q", "--bare", "-b", "main", remote], { env: gitEnv });
      await git(repo, "init", "-q", "-b", "main");
      await git(repo, "config", "user.name", "Fixture Author");
      await git(repo, "config", "user.email", "fixture@example.invalid");
      await git(repo, "config", "commit.gpgsign", "false");
      await git(repo, "config", "tag.gpgsign", "false");
      await git(repo, "remote", "add", "origin", remote);
      await mkdir(join(repo, "src"), { recursive: true });
      await writeFile(join(repo, "src", "app.ts"), "export const answer = 41;\n");
      await git(repo, "add", ".");
      await git(repo, "commit", "-qm", "First fixture commit");
      await writeFile(join(repo, "src", "app.ts"), "export const answer = 42;\nexport const name = 'fixture';\n");
      await git(repo, "commit", "-qam", "Second fixture commit");
      await writeFile(join(repo, "README.md"), "# Fixture\n");
      await git(repo, "add", ".");
      await git(repo, "commit", "-qm", "Third fixture commit");
      await git(repo, "push", "-q", "origin", "main");
    },
  });
  const { app, page, home } = desktop;
  const commits = (await git(repo, "rev-list", "--reverse", "HEAD")).split("\n");
  report.measurements.commits = commits;
  const bridgeFile = join(home, "electron-profile", "mcp-bridge", "bridge.json");

  // ── Settings → MCP → Use Orvlet from other apps (the real switch) ──
  await openMcpServers(page);
  const toggle = page.getByTestId("settings-mcp-bridge-enabled");
  await toggle.waitFor();
  if ((await toggle.getAttribute("aria-checked")) !== "true") await toggle.click();
  await waitFor(() => access(bridgeFile).then(() => true, () => false), "bridge file");
  await page.getByTestId("settings-back-button").click();
  await page.getByTestId("v4-composer-input").waitFor();
  check("Use Orvlet from other apps was turned on in the real Settings; the private bridge file exists");

  const cli = (args, cwd = repo) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [CLI_BUNDLE, "git", ...args, "--bridge-file", bridgeFile], {
        cwd,
        env: { ...desktop.fixture.env, ...gitEnv },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (data) => (stdout += String(data)));
      child.stderr.on("data", (data) => (stderr += String(data)));
      const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
      child.once("error", reject);
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });
  const dialog = () => page.locator('[role="dialog"]').filter({ has: page.locator('nav[aria-label="Repository history views"]') });
  const pressedView = async () => (await dialog().locator('nav[aria-label="Repository history views"] button[aria-pressed="true"]').innerText()).trim();
  const windowsBefore = app.windows().length;

  // ── Row 1640: orvlet git history ──
  let result = await cli([]);
  assert.equal(result.code, 0, result.stderr);
  await dialog().waitFor({ state: "visible", timeout: 20_000 });
  assert.equal(await pressedView(), "Commit graph");
  await dialog().getByText("Third fixture commit").first().waitFor();
  assert.equal(app.windows().length, windowsBefore, "the existing window was reused");
  check(`\`orvlet git\` (history) opened the Commit graph of the repository in the existing window: "${result.stdout.trim()}"`);
  await shot(page, "1640-1-history.png");

  // ── orvlet git show <commit> ──
  result = await cli(["show", "HEAD~1"]);
  assert.equal(result.code, 0, result.stderr);
  const revision = dialog().getByTestId("git-revision-target");
  await waitFor(async () => (await revision.getAttribute("data-target").catch(() => null)) === commits[1], "revision view for HEAD~1");
  assert.equal(await pressedView(), "Revision");
  await dialog().getByTestId("git-revision-pane").getByText("src/app.ts").first().waitFor();
  await dialog().getByTestId("git-revision-pane").getByText("+export const name = 'fixture';").first().waitFor();
  check(`\`orvlet git show HEAD~1\` opened the Revision view for ${commits[1].slice(0, 12)} with its src/app.ts change`);
  await shot(page, "1640-2-show.png");

  // ── orvlet git diff <from> <to> ──
  result = await cli(["diff", "HEAD~2", "main"]);
  assert.equal(result.code, 0, result.stderr);
  await waitFor(async () => (await revision.getAttribute("data-target").catch(() => null)) === `${commits[0]}..${commits[2]}`, "two-ref diff");
  const pane = dialog().getByTestId("git-revision-pane");
  await pane.getByText("README.md").first().waitFor();
  await pane.getByText("src/app.ts").first().waitFor();
  check("`orvlet git diff HEAD~2 main` opened the Revision view for first..third with README.md and src/app.ts");
  await shot(page, "1640-3-diff.png");

  // ── orvlet git blame <file> (from a subfolder) ──
  result = await cli(["blame", "app.ts"], join(repo, "src"));
  assert.equal(result.code, 0, result.stderr);
  await waitFor(async () => (await dialog().getByTestId("git-blame-path").getAttribute("data-path").catch(() => null)) === "src/app.ts", "blame view");
  assert.equal(await pressedView(), "Blame");
  const blameRows = dialog().locator("[data-blame-line]");
  await waitFor(async () => (await blameRows.count()) === 2, "two blame lines");
  assert.equal(await blameRows.nth(0).getAttribute("data-blame-commit"), commits[1]);
  assert.equal(await blameRows.nth(1).getAttribute("data-blame-commit"), commits[1]);
  check("`orvlet git blame app.ts` from src/ opened the Blame view of src/app.ts with both lines from the second commit");
  await shot(page, "1640-4-blame.png");
  assert.equal(app.windows().length, windowsBefore, "still one window");

  // ── an invalid ref opens nothing ──
  await page.keyboard.press("Escape");
  await dialog().waitFor({ state: "hidden", timeout: 10_000 });
  result = await cli(["show", "no-such-ref"]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Unknown revision: no-such-ref\. Nothing was opened\./u);
  await delay(1_500);
  assert.equal(await dialog().count(), 0, "no workbench opened for an invalid ref");
  check(`An invalid ref exits 1 ("${result.stderr.trim()}") and opens nothing`);

  // ── Row 1641: create an annotated tag on an older commit through the real UI ──
  result = await cli(["history"]);
  assert.equal(result.code, 0, result.stderr);
  await dialog().waitFor({ state: "visible" });
  const rowOf = (subject) => dialog().locator("section button").filter({ hasText: subject }).first();
  await rowOf("First fixture commit").dispatchEvent("click");
  await dialog().getByTestId("git-tag-create-open").click();
  await dialog().getByTestId("git-tag-name").fill("v0.1.0");
  await dialog().getByTestId("git-tag-message").fill("First fixture release");
  await dialog().getByTestId("git-tag-create-submit").click();
  // The fixture repository's own config names signing keys, so the first Git write asks for
  // repository trust (specs/git-hardening.md). The user's answer here: run without its programs.
  const trust = page.getByRole("button", { name: "Run without them" });
  await trust.waitFor({ timeout: 15_000 });
  report.measurements.trustPrompt = (await page.getByText("Run this repository's own programs?").count()) > 0;
  await trust.click();
  await dialog().getByText("Created annotated tag v0.1.0. It was not pushed.").waitFor();
  check("The first tag write asked for repository trust (the fixture's local config names signing keys); the answer \"Run without them\" let the write run hardened");
  const tagList = await git(repo, "tag", "-n");
  assert.match(tagList, /^v0\.1\.0\s+First fixture release$/mu);
  assert.equal(await git(repo, "rev-parse", "v0.1.0^{commit}"), commits[0]);
  assert.equal(await git(repo, "cat-file", "-t", "refs/tags/v0.1.0"), "tag");
  await waitFor(async () => (await rowOf("First fixture commit").innerText()).includes("v0.1.0"), "tag ref in the graph row");
  assert.equal(await git(remote, "tag", "--list"), "", "nothing was pushed");
  report.measurements.gitTagN = tagList;
  check(`An annotated tag created on the older commit shows in the graph and in \`git tag -n\` ("${tagList}"); the bare remote has no tags`);
  await shot(page, "1641-1-created.png");

  // ── duplicate refused ──
  await rowOf("Third fixture commit").dispatchEvent("click");
  await dialog().getByTestId("git-tag-create-open").click();
  await dialog().getByTestId("git-tag-name").fill("v0.1.0");
  await dialog().getByTestId("git-tag-create-submit").click();
  const error = dialog().locator("[data-git-tag-error]");
  await error.waitFor();
  assert.equal((await error.innerText()).trim(), "A tag named v0.1.0 already exists.");
  assert.equal(await git(repo, "rev-parse", "v0.1.0^{commit}"), commits[0], "the tag did not move");
  check('A duplicate name is refused in place ("A tag named v0.1.0 already exists.") and the tag did not move');
  await shot(page, "1641-2-duplicate.png");

  // ── push only when chosen, to the local bare remote ──
  await rowOf("First fixture commit").dispatchEvent("click");
  await dialog().getByTestId("git-tag-push-v0.1.0").click();
  const remoteSelect = dialog().getByTestId("git-tag-push-remote");
  await remoteSelect.waitFor();
  assert.deepEqual(await remoteSelect.locator("option").allInnerTexts(), ["origin"]);
  assert.equal(await git(remote, "tag", "--list"), "", "opening the push form pushes nothing");
  await dialog().getByTestId("git-tag-push-submit").click();
  await dialog().getByText("Pushed tag v0.1.0 to origin.").waitFor();
  assert.equal(await git(remote, "tag", "--list"), "v0.1.0");
  assert.equal(await git(remote, "cat-file", "-t", "refs/tags/v0.1.0"), "tag");
  check("Push tag… listed the configured remote and pushed v0.1.0 to the local bare remote only when chosen");

  // ── delete locally only ──
  await dialog().getByTestId("git-tag-delete-v0.1.0").click();
  const confirm = page.getByTestId("git-tag-delete-confirm");
  await confirm.waitFor();
  assert.match(await confirm.innerText(), /Remotes are not changed/u);
  await confirm.getByRole("button", { name: "Delete tag" }).click();
  await dialog().getByText("Deleted tag v0.1.0 locally.").waitFor();
  assert.equal(await git(repo, "tag", "--list"), "", "the local tag is gone");
  assert.equal(await git(remote, "tag", "--list"), "v0.1.0", "the remote tag is untouched");
  await waitFor(async () => !(await rowOf("First fixture commit").innerText()).includes("v0.1.0"), "tag gone from the graph");
  check("Delete tag asked first, removed v0.1.0 locally and left the bare remote's copy in place");
  await shot(page, "1641-3-deleted.png");
  await page.keyboard.press("Escape");
  await dialog().waitFor({ state: "hidden", timeout: 10_000 });

  // ── command palette: Git: Create Tag at HEAD ──
  // The command palette is Cmd+Shift+P by default (Cmd+K is the attention switcher since row 2045).
  await page.keyboard.press("Meta+Shift+p");
  await page.keyboard.type("Create Tag at HEAD");
  await page.getByText("Git: Create Tag at HEAD").first().waitFor({ timeout: 10_000 });
  await page.keyboard.press("Enter");
  await dialog().waitFor({ state: "visible" });
  await dialog().getByTestId("git-tag-create-form").waitFor();
  assert.match(await dialog().getByTestId("git-tag-create-form").innerText(), new RegExp(`Tag commit ${commits[2]}`, "u"));
  await dialog().getByTestId("git-tag-name").fill("head-light");
  await dialog().getByTestId("git-tag-create-submit").click();
  await dialog().getByText("Created lightweight tag head-light. It was not pushed.").waitFor();
  assert.equal(await git(repo, "rev-parse", "head-light"), commits[2]);
  assert.equal(await git(repo, "cat-file", "-t", "refs/tags/head-light"), "commit");
  assert.equal(await git(remote, "tag", "--list"), "v0.1.0", "the new tag was not pushed");
  check("Command palette \"Git: Create Tag at HEAD\" opened the form for HEAD and created a lightweight tag that was not pushed");
  await shot(page, "1641-4-palette-head.png");

  assert.deepEqual(desktop.pageErrors, []);
} catch (error) {
  report.errors.push(error.stack || String(error));
  if (desktop) await desktop.page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
} finally {
  if (desktop) await desktop.close();
  model.close();
  report.finishedAt = new Date().toISOString();
  report.home = desktop?.home;
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
  if (report.errors.length) process.exitCode = 1;
}
