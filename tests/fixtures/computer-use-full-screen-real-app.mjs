// Real-app acceptance of computer_use_set_full_screen (specs/computer-use.md, "Full screen"): the
// source desktop on a disposable home with Computer Use turned on, its normal Local Host and stdio
// agent, the built helper (packages/desktop/resources/computer-use/orvlet-computer-use, from
// `pnpm --dir packages/desktop prepare:computer-use`), and a disposable AppKit window compiled from
// tests/fixtures/computer-use-full-screen-fixture.swift (ORVLET_FULL_SCREEN_FIXTURE) that reports
// its own full-screen state. A scripted model asks for full screen on, then off; each request stops
// at the per-app approval panel and is answered with Allow once; the window must really change.
// Accessibility must already be granted: the fixture first asks the built helper's non-prompting
// `permissions` method and stops if it is missing. Nothing asks for a permission.
// Run: ORVLET_FULL_SCREEN_FIXTURE=<compiled fixture> pnpm exec tsx scripts/verify-computer-use-full-screen-real-app.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { createComputerUseHelperClient } from "../../packages/desktop/src/main/computerUse/computerUseHelperClient.ts";
import { approveOnceIfAsked, launchDesktop, quitDesktop, textOf, waitFor } from "./desktop-acceptance-helpers.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const helperPath = join(root, "packages/desktop/resources/computer-use/orvlet-computer-use");
const fixtureExecutable = process.env.ORVLET_FULL_SCREEN_FIXTURE;
assert.ok(fixtureExecutable, "Set ORVLET_FULL_SCREEN_FIXTURE to the compiled computer-use-full-screen-fixture.swift");
await access(helperPath);
const APP = "OrvletFullScreenFixture";
const DONE = "Full-screen round trip finished.";

// Precondition, never a prompt: the helper's `permissions` reads AXIsProcessTrusted only.
const probe = createComputerUseHelperClient({ executablePath: helperPath, logger: { info: () => {}, warn: () => {} } });
const permissions = await probe.request("permissions", {}, { timeoutMs: 10_000 });
await probe.terminate();
if (permissions?.accessibility !== true) {
  console.log(JSON.stringify({ stopped: "Accessibility is not granted to this process tree; nothing was requested.", permissions }));
  process.exit(2);
}

const model = await startFakeModel([]);
model.script.push(
  { toolCall: { id: "fs_on", name: "computer_use_set_full_screen", arguments: { app: APP, full_screen: true } } },
  { toolCall: { id: "fs_off", name: "computer_use_set_full_screen", arguments: { app: APP, full_screen: false } } },
  { text: [DONE] },
);
const fixture = await createAcpHome(model.port);
const directory = fixture.home;
fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
const report = { directory, permissions, checks: [], errors: [], approvals: [], passed: false };
let app, page, window;
async function check(name) {
  report.checks.push(name);
  console.log(JSON.stringify({ check: name }));
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
}
const toolResults = () =>
  model.turnRequests.flatMap((body) => (body.messages ?? []).filter((message) => message.role === "tool").map((message) => textOf(message.content)));

function launchWindow() {
  const child = spawn(fixtureExecutable, [], { stdio: ["pipe", "pipe", "ignore"] });
  const events = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    try {
      events.push(JSON.parse(line));
    } catch {
      // Not an event line.
    }
  });
  return { child, events };
}
async function answerApproval(label) {
  const panel = page.getByTestId("permission-panel");
  await panel.waitFor({ timeout: 60_000 });
  const text = await panel.innerText();
  report.approvals.push({ label, panel: text.split("\n").slice(0, 6) });
  assert.ok(text.includes(APP), `the approval names the app: ${text}`);
  // While the approval is pending the window does not change.
  await delay(1_000);
  const changed = label === "enter" ? "didEnterFullScreen" : "didExitFullScreen";
  assert.equal(window.events.some((event) => event.event === changed), false, `no ${changed} before Allow once`);
  assert.equal(await approveOnceIfAsked(page), true);
}

try {
  window = launchWindow();
  await waitFor(() => window.events.some((event) => event.event === "ready"), "fixture window ready");
  assert.equal(window.events[0].fullScreen, false);
  await writeFile(
    join(directory, ".orvlet/v2/setting.json"),
    JSON.stringify({
      chromiumHardwareAcceleration: false,
      settingsSyncFirstRunPromptHandled: true,
      memoryEnabled: false,
      computerUseEnabled: true,
      computerUseAllowedApps: [],
      lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
      recentProjects: [fixture.workspace],
    }),
  );
  ({ app, page } = await launchDesktop(fixture, "Orvlet full screen"));
  page.on("pageerror", (error) => report.errors.push(error.message));
  await page.getByTestId("v4-composer-input").fill("Put the fixture window into full screen and back.");
  await page.getByTestId("v4-composer-input").press("Escape");
  await page.getByTestId("v4-composer-send").click();

  await answerApproval("enter");
  await waitFor(() => window.events.some((event) => event.event === "didEnterFullScreen" && event.fullScreen === true), "AppKit reports full screen", 30_000);
  await check("The model's computer_use_set_full_screen stopped at the per-app approval naming the app; after Allow once the real window entered full screen (AppKit didEnterFullScreen)");

  await answerApproval("leave");
  await waitFor(() => window.events.some((event) => event.event === "didExitFullScreen" && event.fullScreen === false), "AppKit reports windowed", 30_000);
  await page.getByText(DONE, { exact: true }).first().waitFor({ timeout: 60_000 });
  report.toolResults = toolResults();
  assert.ok(report.toolResults.some((text) => text.includes("is now in full screen")), JSON.stringify(report.toolResults));
  assert.ok(report.toolResults.some((text) => text.includes("is now not in full screen")), JSON.stringify(report.toolResults));
  await page.screenshot({ path: join(directory, "task.png") });
  await check("The second request also needed Allow once; the window left full screen and the model received both observed results");
  report.windowEvents = window.events.filter((event) => event.event !== "didMove");
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  report.windowEvents ??= window?.events;
  if (page && !page.isClosed()) await page.screenshot({ path: join(directory, "failure.png") }).catch(() => {});
} finally {
  if (app) report.exitCode = await quitDesktop(app).catch((error) => String(error));
  window?.child.stdin.end();
  await delay(500);
  if (window && window.child.exitCode === null) window.child.kill("SIGKILL");
  await model.close();
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ complete: true, passed: report.passed, checks: report.checks.length, receipt: join(directory, "receipt.json") }));
}
if (!report.passed) process.exitCode = 1;
