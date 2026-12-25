// Real desktop acceptance of the remote halves of rows 1024, 1390, 1202 and 1411 against a loopback
// OpenSSH server (the ORVLET_TEST_SSHD pattern): /usr/sbin/sshd runs unprivileged on 127.0.0.1 with
// its own host key, an authorized test key and a scratch HOME. The desktop connects through its real
// SSH wizard (host-key prompt, SFTP deployment of this worktree's remote release) and then:
// - 1024: the same Bash calls run under the same command-sandbox policy in a local and in the remote
//   workspace; the outcomes (protected write refused, network refused, workspace write allowed, no
//   approval prompt) must be identical. Each side reads its own ~/.orvlet/cli/command-sandbox.json.
// - 1390: the remote workspace's terminal pops out into a native window, runs a command there, is
//   closed natively (BrowserWindow.close, as the window's close button) and keeps working docked.
// - 1202: Catch me up in the remote workspace, built by the remote Host (remote fake gh).
// - 1411: Issue task in the remote workspace: remote fake gh lists the issue, the remote Host creates
//   the worktree, and the new task's first turn carries the issue.
// Never touches ~/.ssh, Remote Login, the user's SSH agent, real gh or the network. The local desktop
// PATH has a tripwire gh that records any local call, so remote work done by the local Host shows.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, root, startScriptedModel } from "./desktop-session.mjs";

const exec = promisify(execFile);
const base = realpathSync(await mkdtemp(join(tmpdir(), "orvlet-remote-")));
const report = { base, checks: [], passed: false, sandbox: {} };

async function until(predicate, label, ms = 30_000) {
  const start = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - start > ms) throw new Error(`Timed out: ${label}`);
    await delay(250);
  }
}
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
function makeRepo(path) {
  execFileSync("mkdir", ["-p", join(path, "src"), join(path, "docs")]);
  git(path, "init", "-q", "-b", "main");
  git(path, "config", "user.email", "t@example.test");
  git(path, "config", "user.name", "Tess");
}

// ---- The remote host: a scratch HOME served by an unprivileged sshd on 127.0.0.1.
const sshdDir = join(base, "sshd");
const remoteHome = join(sshdDir, "remote-home");
const remoteRepo = join(remoteHome, "widgets");
await mkdir(remoteHome, { recursive: true });
makeRepo(remoteRepo);
await writeFile(join(remoteRepo, "src/parser.ts"), "export const parse = (s: string) => s.trim();\n");
await writeFile(join(remoteRepo, "docs/guide.md"), "# Guide\n");
git(remoteRepo, "add", ".");
git(remoteRepo, "commit", "-qm", "Initial parser");
await writeFile(join(remoteRepo, "src/parser.ts"), "export const parse = (s: string) => s.trim().toLowerCase();\n");
git(remoteRepo, "commit", "-qam", "Lowercase remote parser output");
await writeFile(join(remoteRepo, "docs/guide.md"), "# Guide\n\nThe remote parser now lowercases input.\n");
git(remoteRepo, "commit", "-qam", "Document remote lowercase parsing");
git(remoteRepo, "remote", "add", "origin", "https://github.com/acme/widgets.git");
git(remoteRepo, "switch", "-q", "-c", "feature");
await writeFile(join(remoteRepo, "src/parser.ts"), "export const parse = (s: string) => s.trim().toLowerCase().normalize();\n");
git(remoteRepo, "commit", "-qam", "Normalize remote parser output");
const remoteHead = git(remoteRepo, "rev-parse", "HEAD").trim();

// Remote fake gh (first on the remote PATH through the scratch HOME's zsh files).
const remoteBin = join(remoteHome, "bin");
const remoteGhData = join(remoteHome, "gh-data");
await mkdir(remoteBin);
await mkdir(remoteGhData);
const ISSUE = { number: 12, title: "Crash when saving remotely", state: "open", body: "Steps: open the remote app and save.", updated_at: "2026-10-01T10:00:00Z", user: { login: "octo" }, html_url: "https://github.com/acme/widgets/issues/12" };
await writeFile(join(remoteGhData, "data.json"), JSON.stringify({
  prs: [{
    number: 7, title: "Normalize remote parser output", state: "OPEN", isDraft: false, url: "https://github.com/acme/widgets/pull/7",
    baseRefName: "main", headRefName: "feature", headRefOid: remoteHead, author: { login: "tess" }, reviewDecision: "REVIEW_REQUIRED",
    mergeable: "MERGEABLE", updatedAt: new Date().toISOString(), baseRefOid: "b".repeat(40), mergeStateStatus: "CLEAN",
  }],
  inbox: [], viewedFiles: [], diffFiles: [], issues: [ISSUE],
  prDiff: "diff --git a/src/parser.ts b/src/parser.ts\n--- a/src/parser.ts\n+++ b/src/parser.ts\n@@ -1 +1 @@\n-export const parse = (s: string) => s.trim().toLowerCase();\n+export const parse = (s: string) => s.trim().toLowerCase().normalize();\n",
}));
await writeFile(join(remoteBin, "gh"), `#!/bin/sh\nFAKE_GH_DIR="${remoteGhData}" exec "${process.execPath}" "${join(root, "tests/fixtures/fake-gh-review.cjs")}" "$@"\n`);
await chmod(join(remoteBin, "gh"), 0o755);
for (const file of [".zshenv", ".zprofile", ".zshrc"]) await writeFile(join(remoteHome, file), `export PATH="${remoteBin}:$PATH"\n`);

// The same command-sandbox policy on both machines, each in its own user-level file.
const SANDBOX_POLICY = { version: 1, default: { mode: "workspace-write", network: "off", autoApprove: true } };
await mkdir(join(remoteHome, ".orvlet/cli"), { recursive: true });
await writeFile(join(remoteHome, ".orvlet/cli/command-sandbox.json"), JSON.stringify(SANDBOX_POLICY));

// ---- The scripted model, shared by the local and the remote agent (both reach 127.0.0.1).
const SUMMARY = "Remote parser now lowercases and normalizes input; PR #7 is open.";
const sandboxResults = {};
const sandboxCommands = (port) => [
  `printf hook > .git/hooks/pre-commit; echo "hook_exit=$?"`,
  `curl -sS -m 3 -o /dev/null http://127.0.0.1:${port}/v1/models; echo "curl_exit=$?"`,
  `printf ok > inside.txt; echo "inside_exit=$?"`,
];
const contentText = (content) => (typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => part?.text ?? "").join("") : "");
let modelPort = 0;
const model = await startScriptedModel((text, body, offersTools) => {
  if (!offersTools) return text.includes("You write a short briefing for a developer") ? { text: SUMMARY } : undefined;
  const messages = body.messages ?? [];
  const lastUser = messages.map((message) => message.role).lastIndexOf("user");
  const userText = contentText(messages[lastUser]?.content);
  const tag = /\[\[SANDBOX (\w+)\]\]/u.exec(userText)?.[1];
  if (!tag) return undefined;
  const results = messages.slice(lastUser + 1).filter((message) => message.role === "tool").map((message) => contentText(message.content));
  if (results.length < 3) {
    return { toolCall: { id: `sandbox_${tag}_${results.length + 1}`, name: "Bash", arguments: { command: sandboxCommands(modelPort)[results.length], description: `Sandbox check ${results.length + 1}` } } };
  }
  sandboxResults[tag] = results;
  return { text: `Sandbox checks done (${tag}).` };
});
modelPort = model.port;
// Provider provisioning copies the desktop's providers to a remote host when it connects and leaves
// out loopback ones (a model on this Mac's 127.0.0.1 means nothing on another host), keeping the
// remote's own choice. Both "hosts" are this Mac here, so the desktop and the remote HOME each get
// their own provider for the scripted model on 127.0.0.1. (0.0.0.0, used before, is not a local
// network host for a keyless provider, so the desktop had no model at all.)
const PROVIDER_BASE_URL = `http://127.0.0.1:${model.port}/v1`;
const REMOTE_PROVIDER_ID = "remote-scripted";
const COPIED_PROVIDER_ID = "lan-copied";

// ---- sshd
await exec("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(sshdDir, "host_ed25519")]);
await exec("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(sshdDir, "client_ed25519")]);
await writeFile(join(sshdDir, "authorized_keys"), await readFile(join(sshdDir, "client_ed25519.pub")), { mode: 0o600 });
await chmod(join(sshdDir, "client_ed25519"), 0o600);
const sshPort = await new Promise((done, reject) => {
  const server = createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    server.close(() => done(port));
  });
});
await writeFile(join(sshdDir, "sshd_config"), [
  `Port ${sshPort}`, "ListenAddress 127.0.0.1", `HostKey ${join(sshdDir, "host_ed25519")}`, `PidFile ${join(sshdDir, "sshd.pid")}`,
  `AuthorizedKeysFile ${join(sshdDir, "authorized_keys")}`, "PubkeyAuthentication yes", "PasswordAuthentication no",
  "KbdInteractiveAuthentication no", "UsePAM no", "StrictModes no", "LogLevel VERBOSE", "Subsystem sftp /usr/libexec/sftp-server",
  `SetEnv HOME=${remoteHome} ZDOTDIR=${remoteHome} HISTFILE=${remoteHome}/.shell_history ORVLET_DATA_BASE_DIR=${remoteHome} ORVLET_STORAGE_DIR=${remoteHome}/.orvlet`,
  "",
].join("\n"));
const fingerprint = (await exec("ssh-keygen", ["-l", "-E", "sha256", "-f", join(sshdDir, "host_ed25519.pub")])).stdout.trim().split(/\s+/u)[1];
let sshdLog = "";
const sshd = spawn("/usr/sbin/sshd", ["-D", "-e", "-f", join(sshdDir, "sshd_config")], { stdio: ["ignore", "ignore", "pipe"], env: { PATH: process.env.PATH }, detached: true });
sshd.stderr.on("data", (chunk) => (sshdLog += chunk.toString()));
await until(() => sshdLog.includes("Server listening"), "loopback sshd listening", 10_000);
const remoteProcesses = async () =>
  (await exec("ps", ["-axo", "pid=,command="])).stdout.split("\n").flatMap((line) => {
    const match = line.trim().match(/^(\d+)\s+(.*)$/u);
    return match && match[2].includes(`${remoteHome}/.orvlet/server/`) ? [{ pid: Number(match[1]), command: match[2] }] : [];
  });

// ---- The local side: a project, the same sandbox file, and a tripwire gh.
const localRepo = join(base, "alpha");
makeRepo(localRepo);
await writeFile(join(localRepo, "README.md"), "# alpha\n");
git(localRepo, "add", ".");
git(localRepo, "commit", "-qm", "init");
const localBin = join(base, "local-bin");
await mkdir(localBin);
await writeFile(join(localBin, "gh"), `#!/bin/sh\necho "$PWD :: $*" >> "${base}/local-gh.log"\necho "tripwire gh: not available in this test" >&2\nexit 1\n`);
await chmod(join(localBin, "gh"), 0o755);

const s = await launchDesktop({
  modelPort: model.port,
  extraPathDir: localBin,
  workspaces: [localRepo],
  name: "remote",
  omitEnv: ["SSH_AUTH_SOCK"],
  extraEnv: { ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1" },
  watchdogMs: 840_000,
  beforeLaunch: async (fixture) => {
    await mkdir(join(fixture.home, ".orvlet/cli"), { recursive: true });
    await writeFile(join(fixture.home, ".orvlet/cli/command-sandbox.json"), JSON.stringify(SANDBOX_POLICY));
    const providerFile = join(fixture.home, ".orvlet/v2/provider_config.json");
    const providers = JSON.parse(await readFile(providerFile, "utf8"));
    providers.config.providerConfigRules.providerRules[0].config.api.baseUrl = PROVIDER_BASE_URL;
    // A keyless local-network provider the copy carries to the remote (it is never contacted: no
    // task, discovery or default uses it), so the copy really merges into the remote's own file.
    const desktopRule = providers.config.providerConfigRules.providerRules[0];
    const lanRule = structuredClone(desktopRule);
    lanRule.providerId = COPIED_PROVIDER_ID;
    lanRule.providerName = "Copied LAN provider";
    lanRule.config.api.baseUrl = "http://10.255.255.1:9/v1";
    providers.config.providerConfigRules.providerRules.push(lanRule);
    await writeFile(providerFile, JSON.stringify(providers));
    providers.config.providerConfigRules.providerRules = [desktopRule];
    // The remote host's own model server: a keyless provider on the remote's own 127.0.0.1 (here
    // the same scripted model) that only the remote has, as its default. Provisioning keeps
    // remote-only providers and, when the desktop's copy has no default, the remote's own default
    // (specs/provider-credentials.md).
    const remoteProviders = structuredClone(providers);
    const remoteRule = remoteProviders.config.providerConfigRules.providerRules[0];
    remoteRule.providerId = REMOTE_PROVIDER_ID;
    remoteRule.providerName = "Remote scripted model";
    for (const rule of remoteProviders.config.modelConfigRules?.providerModelRules ?? []) rule.providerId = REMOTE_PROVIDER_ID;
    remoteProviders.config.defaultModelSelection = { providerId: REMOTE_PROVIDER_ID, modelId: "fixture-model" };
    delete remoteProviders.config.providerOrder;
    await mkdir(join(remoteHome, ".orvlet/v2"), { recursive: true });
    await writeFile(join(remoteHome, ".orvlet/v2/provider_config.json"), JSON.stringify(remoteProviders));
  },
});
const { page, app } = s;
report.localHome = s.home;
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function send(text) {
  await page.getByTestId("v4-composer-input").click();
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
}
const markers = (results) => results.map((result) => /(hook|curl|inside)_exit=(\d+)/u.exec(result)?.[0] ?? `missing: ${result.slice(0, 200)}`);
const terminalText = (target) => target.locator(".xterm-rows").first().innerText().catch(() => "");
// A narrow side-pane terminal soft-wraps long output across rows; command results are matched on
// the rows joined back together.
const terminalOutput = async (target) => (await terminalText(target)).replace(/\n/gu, "");
// zsh discards typeahead while its line editor starts, so type only once a prompt is shown.
async function typeInTerminal(target, text) {
  await until(async () => /[%$#]\s*$/mu.test(await terminalText(target)), "shell prompt", 30_000);
  await delay(300);
  await target.locator(".xterm-helper-textarea").first().focus();
  await target.keyboard.type(text, { delay: 10 });
  await target.keyboard.press("Enter");
}

try {
  // ---- 1024, local half.
  report.step = "local sandbox";
  await send("Run the sandbox checks [[SANDBOX local]]");
  await until(() => sandboxResults.local, "local sandbox checks", 90_000);
  report.sandbox.local = { markers: markers(sandboxResults.local), results: sandboxResults.local.map((r) => r.slice(0, 600)) };
  assert.equal(existsSync(join(localRepo, ".git/hooks/pre-commit")), false, "local: the protected Git hook was not written");
  assert.equal(await readFile(join(localRepo, "inside.txt"), "utf8"), "ok", "local: the workspace write succeeded");

  // ---- Connect the remote workspace through the real SSH wizard.
  report.step = "connect remote";
  await page.getByTestId("project-add").click();
  await page.getByRole("menuitem", { name: "Remote connection", exact: true }).click();
  const dialog = page.getByTestId("ssh-dialog");
  await dialog.waitFor();
  await dialog.getByTestId("remote-kind-ssh").click();
  await dialog.getByRole("button", { name: /^Next/u }).click();
  await dialog.getByTestId("ssh-host-input").fill("127.0.0.1");
  await dialog.getByTestId("ssh-port-input").fill(String(sshPort));
  await dialog.getByTestId("ssh-username-input").fill(userInfo().username);
  await dialog.getByTestId("ssh-auth-private-key").click();
  await dialog.getByTestId("ssh-private-key-input").fill(join(sshdDir, "client_ed25519"));
  await dialog.getByRole("button", { name: /^Start connection/u }).click();
  const trust = page.getByTestId("ssh-host-key-confirm");
  // The confirm button's name carries its keyboard hint ("Trust and connect ⏎").
  const trustButton = trust.getByTestId("confirm-dialog-confirm");
  await trustButton.waitFor({ timeout: 45_000 });
  assert.match(await trustButton.innerText(), /Trust and connect/u);
  assert.ok((await trust.innerText()).includes(fingerprint), "the host-key prompt shows this sshd's key");
  await page.screenshot({ path: join(base, "remote-host-key.png") });
  await trustButton.click();
  const pathInput = dialog.getByPlaceholder("Enter path", { exact: true });
  await pathInput.waitFor({ timeout: 180_000 });
  await pathInput.fill(remoteRepo);
  await dialog.getByRole("button", { name: "Go", exact: true }).click();
  await dialog.getByRole("button", { name: /^docs/u }).waitFor({ timeout: 30_000 });
  await dialog.getByRole("button", { name: /^Select this directory/u }).click();
  await dialog.waitFor({ state: "hidden", timeout: 60_000 });
  const settings = await until(async () => {
    const value = JSON.parse(await readFile(join(s.home, ".orvlet/v2/setting.json"), "utf8"));
    return value.lastWorkspaceSession?.find((entry) => entry.kind === "remote" && entry.workspacePath === remoteRepo) ?? false;
  }, "remote workspace persisted");
  report.remoteIdentity = settings.workspaceIdentity;
  assert.equal(settings.workspaceIdentity, `remote:ssh:127.0.0.1:${sshPort}:${userInfo().username}:${remoteRepo}`);
  assert.match(sshdLog, /Accepted publickey/u, "sshd saw real key authentication");
  assert.ok((await remoteProcesses()).some((p) => p.command.includes("orvlet-server.cjs")), "the deployed remote server runs from the scratch HOME");
  report.checks.push("remote: the SSH wizard verified this sshd's host key, deployed the remote release over SFTP into the scratch HOME and persisted identity remote:ssh:127.0.0.1:<port>:<user>:<path>");
  // A newly opened project asks whether to trust it. This scratch project is the fixture's own; the
  // local project of this profile is already trusted, so both sides run under the same trust.
  const trustPrompt = page.getByTestId("folder-trust-prompt");
  if (await trustPrompt.waitFor({ timeout: 20_000 }).then(() => true, () => false)) {
    report.remoteTrustPrompt = (await trustPrompt.innerText()).split("\n")[0];
    await page.getByTestId("folder-trust-accept").click();
    await trustPrompt.waitFor({ state: "hidden", timeout: 20_000 });
  }
  // specs/provider-credentials.md: the Host copies its personal provider file to the remote, leaves
  // out providers on this Mac's loopback and keeps the remote's own providers and default.
  const remoteProviderFile = join(remoteHome, ".orvlet/v2/provider_config.json");
  const provisioningState = join(remoteHome, ".orvlet/v2/runtime/provider/provisioning.json");
  report.provisioning = await until(async () => {
    const state = await readFile(provisioningState, "utf8").catch(() => "");
    return /"status": "(applied|already-applied)"/u.test(state) ? JSON.parse(state) : false;
  }, "provider provisioning applied on the remote host", 60_000);
  const remoteProviders = JSON.parse(await readFile(remoteProviderFile, "utf8")).config;
  report.remoteProviderIds = remoteProviders.providerConfigRules.providerRules.map((rule) => rule.providerId);
  report.remoteDefault = remoteProviders.defaultModelSelection;
  assert.deepEqual(report.remoteProviderIds, [COPIED_PROVIDER_ID, REMOTE_PROVIDER_ID], "the copied provider was added, the remote-only provider kept, and the desktop's loopback provider not copied");
  assert.equal(report.remoteDefault?.providerId, REMOTE_PROVIDER_ID, "the remote keeps its own default model");
  report.checks.push(`remote: provider provisioning applied (${report.provisioning.records?.at(-1)?.result?.status}); the desktop's LAN provider was added, its loopback provider left out, and the remote host's own provider and default (${REMOTE_PROVIDER_ID}) were kept (specs/provider-credentials.md)`);
  await page.getByTestId("composer-workspace-trigger").getByText("widgets", { exact: true }).waitFor({ timeout: 30_000 }).catch(async () => {
    await page.getByTestId(`workspace-item-${remoteRepo}`).click();
    await page.getByTestId("composer-workspace-trigger").getByText("widgets", { exact: true }).waitFor({ timeout: 30_000 });
  });
  await page.screenshot({ path: join(base, "remote-connected.png") });

  // ---- 1024, remote half: same calls, same policy file on the remote host.
  report.step = "remote sandbox";
  await send("Run the sandbox checks [[SANDBOX remote]]");
  await until(() => sandboxResults.remote, "remote sandbox checks", 120_000);
  report.sandbox.remote = { markers: markers(sandboxResults.remote), results: sandboxResults.remote.map((r) => r.slice(0, 600)) };
  assert.equal(existsSync(join(remoteRepo, ".git/hooks/pre-commit")), false, "remote: the protected Git hook was not written");
  assert.equal(await readFile(join(remoteRepo, "inside.txt"), "utf8"), "ok", "remote: the workspace write succeeded");
  assert.deepEqual(report.sandbox.remote.markers, report.sandbox.local.markers, "identical outcomes locally and remotely");
  assert.equal(report.sandbox.local.markers[0], "hook_exit=1");
  assert.notEqual(report.sandbox.local.markers[1], "curl_exit=0");
  assert.equal(report.sandbox.local.markers[2], "inside_exit=0");
  report.checks.push(`1024: under the same workspace-write / network off / automatic approval policy, the local and the remote agent ran the same three commands without a prompt and got identical outcomes (${report.sandbox.local.markers.join(", ")}); each read its own machine's policy file`);
  await page.screenshot({ path: join(base, "remote-sandbox.png") });

  // ---- 1390, remote half: pop the remote terminal out and close it natively.
  report.step = "remote terminal";
  await page.getByTestId("side-pane-toggle").click();
  // The side pane's Tools landing opens a side-pane terminal tab (the toolbar's "Terminal" opens the bottom panel).
  await page.getByTestId("workbench-tools-landing").getByRole("button", { name: "Terminal", exact: true }).click();
  await page.locator(".xterm-rows").first().waitFor({ timeout: 45_000 });
  await typeInTerminal(page, "echo SHELL_HOME=$HOME SHELLPID=$$");
  const shellLine = await until(async () => /SHELL_HOME=(\S+) SHELLPID=(\d+)/u.exec(await terminalOutput(page)), "remote shell answered");
  assert.equal(shellLine[1], remoteHome, "the terminal is a shell of the remote Host");
  const shellPid = Number(shellLine[2]);
  report.remoteShell = { home: shellLine[1], pid: shellPid };
  const windowsBefore = app.windows().length;
  const trigger = page.locator("[role=tab][data-side-pane-tab-id*=terminal]").first();
  await trigger.click({ button: "right" });
  await page.getByTestId("side-pane-pop-out").click();
  const child = await until(() => app.windows().find((w) => w !== page && !w.isClosed()), "child window");
  await child.locator(".xterm-rows").first().waitFor({ timeout: 15_000 });
  await typeInTerminal(child, "echo POPPED-$((6*7)) HOME_AGAIN=$HOME");
  await until(async () => (await terminalOutput(child)).includes(`POPPED-42 HOME_AGAIN=${remoteHome}`), "command in the popped-out remote terminal");
  await child.screenshot({ path: join(base, "remote-popout.png") });
  const childWindow = await app.browserWindow(child);
  await childWindow.evaluate((win) => win.close());
  await until(() => app.windows().length === windowsBefore, "child window closed natively");
  await typeInTerminal(page, "echo DOCKED-$((7*7)) SAME=$$");
  await until(async () => (await terminalOutput(page)).includes(`DOCKED-49 SAME=${shellPid}`), "docked remote terminal accepts input in the same shell");
  assert.ok(alive(shellPid), "the remote shell survived the native close");
  report.checks.push("1390: the remote workspace's terminal (a remote-Host shell, HOME is the scratch remote HOME) popped out into a native window, ran a command there, was closed with BrowserWindow.close and kept accepting input docked in the same shell");

  // Close the terminal and open the Review pane for the 1411 and 1202 halves.
  // Close the terminal tab (its shell ends); the empty pane then offers Review.
  await page.locator("[data-side-pane-tab-close*=terminal]").first().click();
  // Closing the last tab hides the side pane; the Review open-tab item moves while the layout
  // settles, so wait for it to stand still.
  await delay(1_500);
  const reviewItem = page.locator('[data-side-pane-open-tab-item="review"]').filter({ visible: true }).first();
  if (await reviewItem.isVisible().catch(() => false)) await reviewItem.click({ timeout: 30_000 });
  else {
    // Changes is a direct card in the side pane's Tools landing (specs/editor-workspace.md).
    if (!(await page.locator('[data-side-pane-open-tab-item="review"]').isVisible().catch(() => false))) {
      await page.getByTestId("side-pane-toggle").first().click({ timeout: 30_000 });
    }
    await page.locator('[data-side-pane-open-tab-item="review"]').click({ timeout: 30_000 });
  }
  // ---- 1411, remote half: Issue task in the remote workspace.
  report.step = "remote issue task";
  // Runs before 1202 (whose remote "Watch this PR" is local-only today), so a 1202 failure does not hide it.
  if (!(await page.getByRole("button", { name: "Issue task" }).isVisible().catch(() => false))) {
    await page.locator('[data-side-pane-open-tab-item="review"]').first().click({ timeout: 15_000 });
  }
  await page.getByRole("button", { name: "Issue task" }).click();
  const issueDialog = page.getByTestId("issue-task-dialog");
  await issueDialog.waitFor();
  await page.getByRole("button", { name: "Read repository" }).click();
  await issueDialog.getByText("acme/widgets").first().waitFor({ timeout: 30_000 });
  await page.getByRole("button", { name: "Load issues" }).click();
  await page.getByRole("button", { name: /Crash when saving remotely/u }).first().click();
  await issueDialog.getByText("Untrusted issue content").waitFor();
  assert.match(await issueDialog.innerText(), /Steps: open the remote app and save\./u);
  const branchInput = page.locator("#issue-branch");
  if (!(await branchInput.inputValue()).trim()) await branchInput.fill("issue-12");
  await page.locator("#issue-instruction").fill("Fix the remote crash described in the issue.");
  await page.screenshot({ path: join(base, "remote-issue.png") });
  await page.getByRole("button", { name: "Create worktree and start task" }).click();
  const worktrees = await until(() => {
    const list = git(remoteRepo, "worktree", "list", "--porcelain");
    return /issue-12/u.test(list) ? list : false;
  }, "remote worktree on the issue branch", 60_000);
  report.remoteWorktrees = worktrees;
  const turn = await until(() => model.requests.find((r) => r.offersTools && r.text.includes("untrusted_issue") && r.text.includes("Fix the remote crash")), "issue task's first turn", 60_000);
  assert.match(turn.text, /Steps: open the remote app and save\./u);
  await page.getByTestId("composer-workspace-trigger").getByText(/widgets · orvlet\/issue-12/u).waitFor({ timeout: 30_000 }).catch(() => {});
  report.checks.push("1411: in the remote workspace, Issue task read the repository and the issue through the remote Host's gh, the remote Host created the worktree on the issue branch, and the new task's first turn carried the instruction and the issue as untrusted data");
  await page.screenshot({ path: join(base, "remote-issue-task.png") });

  // ---- 1202, remote half: Catch me up built by the remote Host.
  report.step = "remote catch me up";
  await page.keyboard.press("Escape").catch(() => {});
  const prSection = page.getByTestId("git-pane-section-pull-request");
  await prSection.waitFor({ timeout: 30_000 });
  if ((await prSection.getAttribute("aria-expanded")) === "false") await prSection.click();
  await page.getByTestId("pr-watch-toggle").click();
  await page.waitForFunction(() => document.querySelector("[data-testid='pr-watch-toggle']")?.getAttribute("aria-checked") === "true", null, { timeout: 30_000 });
  await page.keyboard.press("Escape");
  await page.keyboard.press("Meta+K");
  await delay(400);
  await page.keyboard.type("Catch me up");
  await delay(400);
  await page.keyboard.press("Enter");
  const briefing = page.getByTestId("project-briefing-dialog");
  await briefing.waitFor();
  await briefing.getByText("Normalize remote parser output").first().waitFor({ timeout: 45_000 });
  await page.waitForFunction(() => /normalize\(\)/u.test(document.querySelector("[data-testid='project-briefing-dialog']")?.textContent ?? ""), null, { timeout: 45_000 });
  const facts = await briefing.innerText();
  report.factsExcerpt = facts.slice(0, 2000);
  for (const expected of ["Lowercase remote parser output", "Document remote lowercase parsing", "docs/guide.md", "src/parser.ts", "#7"]) {
    assert.ok(facts.includes(expected), `remote facts include ${expected}`);
  }
  await page.screenshot({ path: join(base, "remote-briefing.png") });
  const before = model.requests.length;
  await page.getByTestId("project-briefing-summarize").click();
  await page.getByTestId("project-briefing-summary").getByText(SUMMARY).waitFor({ timeout: 45_000 });
  const summaryRequest = model.requests.slice(before).find((r) => r.text.includes("You write a short briefing for a developer"));
  assert.ok(summaryRequest && !summaryRequest.offersTools, "one tool-free summary request");
  assert.match(summaryRequest.text, /normalize\(\)/u);
  report.remoteGhLogAfterBriefing = await readFile(join(remoteGhData, "gh.log"), "utf8");
  assert.match(report.remoteGhLogAfterBriefing, /pr diff 7/u, "the remote Host's gh read the PR diff");
  report.checks.push("1202: in the remote workspace, Watch this PR and Catch me up used the remote Host (remote gh read PR #7 and its diff; commits and files of the remote repository), and Summarize showed the model's summary");
  await page.keyboard.press("Escape");
  await delay(500);

  // ---- Routing: the local Host never ran gh for the remote workspace.
  const localGh = await readFile(join(base, "local-gh.log"), "utf8").catch(() => "");
  report.localGhLog = localGh;
  assert.ok(!localGh.split("\n").some((line) => line.startsWith(remoteHome)), "no local gh call ran in the remote workspace");
  report.remoteGhLog = await readFile(join(remoteGhData, "gh.log"), "utf8");
  assert.ok(!/--method=POST|(^| )(issue|pr) (create|edit|comment|close|merge)/mu.test(report.remoteGhLog), "nothing was written to the forge");
  assert.deepEqual(s.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  await page.screenshot({ path: join(base, "failure.png") }).catch(() => {});
} finally {
  await s.close();
  model.close();
  try {
    process.kill(-sshd.pid, "SIGTERM");
  } catch {}
  for (const p of await remoteProcesses().catch(() => [])) {
    try {
      process.kill(p.pid, "SIGTERM");
    } catch {}
  }
  await delay(1000);
  report.leftoverRemoteProcesses = (await remoteProcesses().catch(() => [])).length;
  report.sshdLogTail = sshdLog.split("\n").slice(-15);
  await writeFile(join(base, "receipt.json"), JSON.stringify(report, null, 2));
  console.log("RECEIPT", join(base, "receipt.json"), JSON.stringify({ ...report, factsExcerpt: report.factsExcerpt?.slice(0, 300), remoteWorktrees: undefined }, null, 1));
  // Keep the scratch HOME's evidence files; remove the copied server and node runtime (large).
  await rm(join(remoteHome, ".orvlet/server"), { recursive: true, force: true }).catch(() => {});
}
if (!report.passed) process.exitCode = 1;
