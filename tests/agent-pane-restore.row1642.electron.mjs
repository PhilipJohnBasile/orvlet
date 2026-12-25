// Real Electron acceptance for ledger row 1642 (specs/agent-pane-restart-restore.md), with a
// SIMULATED restart. The owner's real-restart step is in the row's receipt folder (OWNER-REBOOT.md).
//
// Run from the repository root after the CLI packages, `node scripts/build-desktop-agent-cli.mjs`
// and `pnpm --filter ./packages/desktop build:no-runtime-assets`:
//   node --import tsx tests/agent-pane-restore.row1642.electron.mjs
//
// Isolated HOME and profile, `--use-mock-keychain`, Keep terminals running after quit and Keep coding
// agents running on. Two FAKE coding agents on PATH stand in for real CLIs: `claude` writes a
// session file in Claude Code's local layout and honours `--resume <id>`; `gemini` cannot resume.
// The simulation: Main receives a synthetic powerMonitor `shutdown` (the real Main listener runs and
// quits the app), then every process of this profile (terminal host, agents) is killed as a restart
// would, and the app is launched again on the same profile, as after a fresh login.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { pinnedDesktopLaunch } from "./fixtures/run-pinned-desktop.mjs";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { launchDesktop, startScriptedModel } from "./fixtures/desktop-session.mjs";

const exec = promisify(execFile);
const output = process.env.ORVLET_ROW1642_OUTPUT || `/tmp/orvlet-row1642-${process.pid}`;
await mkdir(output, { recursive: true });
const report = { row: 1642, mode: "simulated restart (synthetic powerMonitor shutdown + killed processes + relaunch)", startedAt: new Date().toISOString(), checks: [], measurements: {}, errors: [], screenshots: [] };
const check = (text) => {
  report.checks.push(text);
  console.log(`PASS ${text}`);
};
const shot = async (page, name) => {
  const path = join(output, name);
  await page.screenshot({ path });
  report.screenshots.push(path);
};
async function waitFor(read, label, timeout = 45_000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const value = await read();
    if (value) return value;
    await delay(200);
  }
  throw new Error(`Timed out: ${label}`);
}

const bin = await mkdtemp(join(tmpdir(), "orvlet-row1642-bin-"));
await writeFile(
  join(bin, "claude"),
  `#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.0.0"; exit 0; fi
if [ "$1" = "--resume" ]; then echo "FAKE_CLAUDE_RESUMED $2 in $(pwd -P)"; cat; exit 0; fi
id=$(uuidgen | tr 'A-Z' 'a-z')
for folder in "$(pwd -L)" "$(pwd -P)"; do
  dir="$HOME/.claude/projects/$(printf %s "$folder" | sed 's#[/.]#-#g')"
  mkdir -p "$dir" && echo '{"type":"fixture"}' > "$dir/$id.jsonl"
done
echo "FAKE_CLAUDE_STARTED $id"
cat
`,
);
await writeFile(join(bin, "gemini"), `#!/bin/sh\necho "FAKE_GEMINI_STARTED $*"\ncat\n`);
await chmod(join(bin, "claude"), 0o755);
await chmod(join(bin, "gemini"), 0o755);

const { packagedExecutable } = await pinnedDesktopLaunch();
if (packagedExecutable) {
  const hash = createHash("sha256").update(await readFile(packagedExecutable.path)).digest("hex");
  assert.equal(hash, packagedExecutable.sha256);
  report.executableSha256 = hash;
  report.asarSha256 = process.env.ORVLET_PACKAGED_ASAR_SHA256;
}
report.sourceCommit = process.env.ORVLET_SOURCE_COMMIT;
const model = await startScriptedModel(() => ({ text: "Fixture reply." }));
let desktop;
let fixture;
const launch = async (name) =>
  await launchDesktop({
    executablePath: packagedExecutable?.path,
    modelPort: model.port,
    name,
    extraPathDir: bin,
    launchTimeoutMs: 120_000,
    watchdogMs: 400_000,
    setting: { terminalKeepRunningAfterQuit: true, herdKeepAgentsRunning: true },
    ...(fixture ? { reuseFixture: fixture } : {}),
  });
const screens = async (page) => (await page.locator(".xterm-rows").allInnerTexts()).join("\n----\n");
const restoreFile = () => join(fixture.home, ".orvlet", "terminal", "agent-pane-restore.json");
const readRecords = async () => JSON.parse(await readFile(restoreFile(), "utf8").catch(() => '{"records":[]}')).records;

/** Every process of this profile (terminal host, agents, Local Host), as a restart ends them. */
async function killProfileProcesses() {
  const { stdout } = await exec("/bin/ps", ["-Eww", "-ax", "-o", "pid=,command="], { maxBuffer: 64 * 1024 * 1024 });
  const pids = stdout
    .split("\n")
    .filter((line) => line.includes(`HOME=${fixture.home} `) || line.includes(`${bin}/`))
    .map((line) => Number(line.trim().split(/\s+/u)[0]))
    .filter((pid) => Number.isInteger(pid) && pid !== process.pid);
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  await delay(1_000);
  return pids.length;
}

async function startAgentPanes(page) {
  await page.getByTestId("v4-composer-input").filter({ visible: true }).first().waitFor({ timeout: 60_000 });
  for (const [agent, marker] of [["claude-code", "FAKE_CLAUDE_STARTED"], ["gemini", "FAKE_GEMINI_STARTED"]]) {
    const launchButton = page.getByTestId(`terminal-agent-open-${agent}`);
    if (!(await launchButton.isVisible())) {
      await page.getByTestId("task-settings-button").click();
      await page.getByRole("button", { name: "All settings", exact: true }).first().click();
      await page.getByText("Coding agents", { exact: true }).first().click();
    }
    await launchButton.click({ timeout: 30_000 });
    await waitFor(async () => (await screens(page)).includes(marker), `fixture ${agent} started`);
  }
}

async function simulateRestart(label) {
  const { app } = desktop;
  assert.equal(await app.evaluate(({ app }) => app.isPackaged), Boolean(packagedExecutable));
  const listeners = await app.evaluate(({ powerMonitor }) => powerMonitor.listenerCount("shutdown"));
  assert.ok(listeners >= 1, "Main listens for the system shutdown");
  const closed = new Promise((resolve) => app.process().once("exit", resolve));
  await app.evaluate(({ powerMonitor }) => powerMonitor.emit("shutdown", { preventDefault() {} }));
  assert.equal(await Promise.race([closed, delay(20_000, "timed out", { ref: false })]), 0, "Main quit after shutdown");
  const records = await readRecords();
  report.measurements[`${label}Records`] = records.map((record) => ({ agentId: record.agentId, cwd: record.cwd, sessionId: record.sessionId ?? null, reason: record.reason, scrollbackChars: record.scrollback?.length ?? 0 }));
  await desktop.close();
  desktop = undefined;
  report.measurements[`${label}KilledProcesses`] = await killProfileProcesses();
  return records;
}

try {
  desktop = await launch("row1642-first");
  fixture = desktop.fixture;
  await startAgentPanes(desktop.page);
  const startedId = /FAKE_CLAUDE_STARTED ([0-9a-f-]+)/u.exec(await screens(desktop.page))?.[1];
  assert.ok(startedId, "the fake Claude Code wrote its session");
  check(`Two persistent coding-agent panes run: fake Claude Code (session ${startedId}) and fake Gemini CLI`);
  await shot(desktop.page, "1-agents-running.png");

  // ── Simulated restart 1: Restore ──
  const records = await simulateRestart("restart1");
  const claude = records.find((record) => record.agentId === "claude-code");
  const gemini = records.find((record) => record.agentId === "gemini");
  assert.equal(claude?.sessionId, startedId, "the Claude Code session id was saved");
  assert.equal(claude?.reason, "shutdown");
  assert.match(claude?.scrollback ?? "", /FAKE_CLAUDE_STARTED/u);
  assert.equal(gemini?.sessionId, undefined);
  check(`The synthetic powerMonitor shutdown made Main save restore records and quit (Claude Code session ${startedId}, scrollback kept), then ${report.measurements.restart1KilledProcesses} processes of the profile were killed`);

  desktop = await launch("row1642-relaunch");
  const offer = desktop.page.getByTestId("agent-pane-restore-offer");
  await offer.waitFor({ timeout: 60_000 });
  assert.equal(await offer.locator('[data-agent-pane-offer="claude-code"]').getAttribute("data-resumable"), "true");
  assert.equal(await offer.locator('[data-agent-pane-offer="gemini"]').getAttribute("data-resumable"), "false");
  const offerText = await offer.innerText();
  check(`After the relaunch the offer lists both panes: ${JSON.stringify(offerText.replace(/\s+/gu, " ").trim())}`);
  await shot(desktop.page, "2-offer.png");
  assert.equal(/FAKE_CLAUDE_RESUMED|FAKE_GEMINI_STARTED/u.test(await screens(desktop.page)), false, "nothing restarted before the choice");
  await desktop.page.getByTestId("agent-pane-restore-accept").click();
  // Inactive terminals can defer painting. Inspect each visible buffer separately
  // and distinguish the new process from the replayed scrollback above the notice.
  const readPane = async (name, expected) => {
    await desktop.page.locator("[data-side-pane-tab-id]").filter({ hasText: name }).first().click();
    const read = async () => (await desktop.page.locator(".xterm-rows:visible").allTextContents()).join("\n");
    await waitFor(async () => expected.test(await read()), `${name} restored`, 60_000);
    return read();
  };
  const geminiText = await readPane("Gemini", /it started fresh\.\][\s\S]*FAKE_GEMINI_STARTED/u);
  const restored = await readPane("Claude Code", new RegExp(`FAKE_CLAUDE_RESUMED ${startedId} in `, "u"));
  assert.match(restored, new RegExp(`Resuming Claude Code session ${startedId}\\.`, "u"));
  assert.match(geminiText, /Gemini CLI cannot resume a session; it started fresh\./u);
  const resumedLine = /FAKE_CLAUDE_RESUMED \S+ in (\S+)/u.exec(restored)?.[1];
  const workspaceReal = (await exec("/bin/realpath", [fixture.workspace])).stdout.trim();
  assert.equal(resumedLine, workspaceReal, "the agent resumed in the same folder");
  check(`Restore resumed Claude Code with --resume ${startedId} in ${resumedLine} and started Gemini fresh with a notice; the saved scrollback is shown above`);
  await shot(desktop.page, "3-restored.png");

  // ── Simulated restart 2: Don't Restore ──
  await simulateRestart("restart2");
  desktop = await launch("row1642-decline");
  const offer2 = desktop.page.getByTestId("agent-pane-restore-offer");
  await offer2.waitFor({ timeout: 60_000 });
  await desktop.page.getByTestId("agent-pane-restore-decline").click();
  await offer2.waitFor({ state: "hidden", timeout: 10_000 });
  await delay(3_000);
  assert.equal(/FAKE_CLAUDE_RESUMED|FAKE_GEMINI_STARTED/u.test(await screens(desktop.page)), false, "declining restored nothing");
  const { stdout } = await exec("/bin/ps", ["-ww", "-ax", "-o", "pid=,command="], { maxBuffer: 64 * 1024 * 1024 });
  assert.equal(stdout.split("\n").filter((line) => line.includes(bin) && /claude|gemini/u.test(line) && !line.includes("ps -E")).length, 0, "no agent process started");
  assert.deepEqual(await readRecords(), [], "the declined records are gone");
  check("After a second simulated restart, Don't Restore started nothing and removed the records");
  await shot(desktop.page, "4-declined.png");
  assert.deepEqual(desktop.pageErrors, []);
} catch (error) {
  report.errors.push(error.stack || String(error));
  if (desktop) {
    await desktop.page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
    report.measurements.failureScreens = await screens(desktop.page).catch(() => "");
  }
} finally {
  if (desktop) await desktop.close();
  if (fixture) await killProfileProcesses();
  model.close();
  report.finishedAt = new Date().toISOString();
  report.home = fixture?.home;
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
  if (report.errors.length) process.exitCode = 1;
}
