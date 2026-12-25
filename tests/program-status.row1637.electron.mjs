// Real Electron acceptance for ledger row 1637 (specs/program-status-osc7501.md).
//
// Run from the repository root after the CLI packages, `node scripts/build-desktop-agent-cli.mjs`
// and `pnpm --filter ./packages/desktop build:no-runtime-assets`:
//   node --import tsx tests/program-status.row1637.electron.mjs
//
// The real desktop app (isolated HOME and profile, `--use-mock-keychain`) opens a terminal pane and
// runs the built Orvlet CLI there against a scripted OpenAI-compatible model on 127.0.0.1. The CLI's
// foreground process is `node`, which no agent manifest identifies, so the pane's screen and title
// detection cannot produce a state: everything the tab badge shows comes from OSC 7501. The CLI is
// started without ORVLET_PROGRAM_STATUS, so it only reports because the pane answered the support
// query. A second run with ORVLET_PROGRAM_STATUS=0 must leave the pane without any state.
import assert from "node:assert/strict";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CLI_BUNDLE } from "../apps/orvlet-cli/packages/cli/test/headless-harness.ts";
import { identifyAgent } from "../packages/services/src/herd/domain/agentDetection.ts";
import { launchDesktop, startScriptedModel } from "./fixtures/desktop-session.mjs";

const output = process.env.ORVLET_ROW1637_OUTPUT || `/tmp/orvlet-row1637-${process.pid}`;
await mkdir(output, { recursive: true });
const report = { row: 1637, startedAt: new Date().toISOString(), checks: [], measurements: {}, errors: [], screenshots: [] };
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
    await delay(150);
  }
  throw new Error(`Timed out: ${label}`);
}

let release;
const model = await startScriptedModel(async (text, body, offersTools) => {
  if (!offersTools) return { text: "Fixture title" };
  const messages = body.messages ?? [];
  const last = messages.at(-1);
  if (text.includes("ROW1637_FAIL")) return { error: { status: 400, body: JSON.stringify({ error: { message: "fixture refused this request" } }) } };
  if (text.includes("ROW1637_TOOL")) {
    if (last?.role === "tool") return { text: "ROW1637 tool step finished." };
    // Hold the first answer so "working" is visible before the approval.
    await new Promise((resolve) => {
      release = resolve;
      setTimeout(resolve, 6_000);
    });
    return { toolCall: { id: "call_1637", name: "Bash", arguments: { command: "echo row1637 > row1637.txt", description: "Write the row 1637 marker file" } } };
  }
  return { text: "ROW1637 plain answer." };
});

assert.equal(identifyAgent("node"), null, "the CLI's foreground process is not a known agent");
let desktop;
try {
  desktop = await launchDesktop({ modelPort: model.port, name: "row1637-osc7501", launchTimeoutMs: 120_000, watchdogMs: 600_000 });
  const { page, fixture } = desktop;
  // A launcher that runs the built CLI with the fixture's provider settings, as `exec node …`.
  const launcher = join(fixture.home, "run-orvlet.sh");
  const exports = Object.entries(fixture.env)
    .filter(([key, value]) => value !== undefined && /^[A-Z_]+$/u.test(key))
    .map(([key, value]) => `export ${key}='${String(value).replaceAll("'", "'\\''")}'`)
    .join("\n");
  await writeFile(launcher, `#!/bin/sh\n${exports}\nunset TMUX STY\ncd '${fixture.workspace}'\nexec '${process.execPath}' '${CLI_BUNDLE}' "$@"\n`);
  await chmod(launcher, 0o755);

  // Every badge text the tab shows, in order (a done badge is acknowledged as soon as it is seen).
  await page.evaluate(() => {
    const seen = [];
    globalThis.__row1637Badges = seen;
    const record = () => {
      const badge = document.querySelector('[data-testid="terminal-tab-agent-status"]');
      const text = badge ? `${badge.getAttribute("title") ?? ""}` : "(none)";
      if (seen.at(-1) !== text) seen.push(text);
    };
    new MutationObserver(record).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    record();
  });
  const badges = () => page.evaluate(() => globalThis.__row1637Badges ?? []);

  await page.keyboard.press("Meta+j");
  const xterm = page.locator(".xterm").first();
  await xterm.waitFor({ timeout: 30_000 });
  await delay(1_500);
  await xterm.click();
  const typeLine = async (line) => {
    await page.keyboard.type(line, { delay: 5 });
    await page.keyboard.press("Enter");
  };
  const screen = () => page.locator(".xterm-rows").first().innerText();
  await typeLine(`sh '${launcher}'`);
  // The TUI mounted and the pane answered the support query: its first report (idle) arrived.
  await waitFor(async () => (await badges()).includes("orvlet: Idle"), "the CLI reported idle over OSC 7501", 90_000).catch(async (error) => {
    report.measurements.failureScreen = (await screen().catch(() => "")).split("\n").filter((line) => line.trim()).slice(-15);
    report.measurements.failureBadges = await badges().catch(() => []);
    await shot(page, "0-no-idle-report.png").catch(() => undefined);
    throw error;
  });
  await delay(3_000);
  report.measurements.tuiScreen = (await screen()).split("\n").filter((line) => line.trim()).slice(-8);
  check("The built Orvlet CLI's TUI runs in the desktop terminal pane (foreground process node)");
  await shot(page, "1-tui-started.png");

  // ── working, blocked, done ──
  await typeLine("ROW1637_TOOL please run the marker command");
  await waitFor(async () => (await badges()).some((text) => text.endsWith(": Working")), "Working badge");
  check(`The tab shows "Working" while the turn runs (badges so far: ${JSON.stringify(await badges())})`);
  await shot(page, "2-working.png");
  release?.();
  await waitFor(async () => (await badges()).some((text) => text.endsWith(": Needs you")), "Needs you badge on approval");
  await waitFor(async () => /Write the row 1637 marker file|row1637/u.test(await screen()), "approval prompt on screen");
  check("The tab shows \"Needs you\" (blocked) while the Bash approval waits");
  await shot(page, "3-blocked.png");
  // Approve: the approval list's first entry is Deny, so move to Allow.
  const approvalText = await screen();
  report.measurements.approvalScreen = approvalText.split("\n").filter((line) => line.trim()).slice(-12);
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  await waitFor(async () => /ROW1637 tool step finished\./u.test(await screen()), "tool turn finished", 60_000);
  await waitFor(async () => (await badges()).some((text) => text.endsWith(": Done")), "Done badge");
  check("After the approval was answered the turn finished and the tab showed \"Done\"");
  await shot(page, "4-done.png");

  // ── failed ──
  await typeLine("ROW1637_FAIL this request is refused");
  await waitFor(async () => (await badges()).at(-1)?.endsWith(": Failed"), "Failed badge", 90_000);
  check("A turn the model refused ended with the tab showing \"Failed\"");
  await shot(page, "5-failed.png");
  report.measurements.badgesWithReports = await badges();
  const agentNames = [...new Set(report.measurements.badgesWithReports.filter((text) => text !== "(none)").map((text) => text.split(":")[0]))];
  assert.deepEqual(agentNames, ["orvlet"], "every state came from the CLI's own report (app=orvlet)");
  check(`Every badge came from OSC 7501 reports (agent name "orvlet" from app=orvlet): ${JSON.stringify(report.measurements.badgesWithReports)}`);

  // ── override off ──
  await page.keyboard.press("Control+c");
  await delay(400);
  await page.keyboard.press("Control+c");
  await waitFor(async () => !/Type a prompt/u.test((await screen()).split("\n").slice(-6).join("\n")), "TUI exited", 30_000).catch(() => undefined);
  await delay(1_000);
  await typeLine("printf '\\033]7501;state=clear\\033\\\\'; clear");
  await waitFor(async () => (await badges()).at(-1) === "(none)", "badge cleared", 20_000);
  const before = (await badges()).length;
  await typeLine(`ORVLET_PROGRAM_STATUS=0 sh '${launcher}'`);
  await delay(12_000);
  await shot(desktop.page, "5b-second-tui.png");
  await typeLine("ROW1637_PLAIN with reports off");
  await waitFor(async () => /ROW1637 plain answer\./u.test(await screen()), "plain answer", 60_000);
  await delay(3_000);
  const after = (await badges()).slice(before);
  assert.deepEqual(after.filter((text) => text !== "(none)"), [], `no state with ORVLET_PROGRAM_STATUS=0: ${JSON.stringify(after)}`);
  check("With ORVLET_PROGRAM_STATUS=0 a full turn ran and the tab never showed a state");
  await shot(page, "6-override-off.png");
  await page.keyboard.press("Control+c");
  await delay(300);
  await page.keyboard.press("Control+c");
  assert.deepEqual(desktop.pageErrors, []);
} catch (error) {
  report.errors.push(error.stack || String(error));
  if (desktop) {
    await desktop.page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
    report.measurements.failureScreen = await desktop.page.locator(".xterm-rows").first().innerText().catch(() => "");
    report.measurements.failureBadges = await desktop.page.evaluate(() => globalThis.__row1637Badges ?? []).catch(() => []);
  }
} finally {
  if (desktop) await desktop.close();
  model.close();
  report.modelRequests = model.requests.map((request) => ({ offersTools: request.offersTools, model: request.model }));
  report.finishedAt = new Date().toISOString();
  report.home = desktop?.home;
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
  if (report.errors.length) process.exitCode = 1;
}
