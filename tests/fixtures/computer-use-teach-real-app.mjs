// Real-app acceptance of teach mode (specs/computer-use.md, "Teach mode"): the source desktop on a
// disposable home with Computer Use on, its normal Local Host and stdio agent, the built helper
// (`pnpm --dir packages/desktop prepare:computer-use`) and a disposable AppKit window compiled from
// tests/fixtures/computer-use-teach-fixture.swift (ORVLET_TEACH_FIXTURE) that reports the frame of
// its one check box and every change. A scripted model reads the app, highlights the box and
// waits; the test then acts as the user (a line on the fixture's stdin) and the model reads the
// app again. The real Electron overlay window is inspected from Main.
// Accessibility must already be granted (the helper's non-prompting `permissions` method is read
// first). Nothing asks for a permission and no live microphone, camera or screen capture starts.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { createComputerUseHelperClient } from "../../packages/desktop/src/main/computerUse/computerUseHelperClient.ts";
import { approveOnceIfAsked, launchDesktop, quitDesktop, textOf, waitFor } from "./desktop-acceptance-helpers.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const helperPath = join(root, "packages/desktop/resources/computer-use/orvlet-computer-use");
const fixtureExecutable = process.env.ORVLET_TEACH_FIXTURE;
assert.ok(fixtureExecutable, "Set ORVLET_TEACH_FIXTURE to the compiled computer-use-teach-fixture.swift");
await access(helperPath);
// The helper resolves the process name, which is the compiled executable name.
const APP = basename(fixtureExecutable);
const NOTE = "Turn on Make text bold";
const DONE = "Teach step confirmed: the check box is on.";

const probe = createComputerUseHelperClient({ executablePath: helperPath, logger: { info: () => {}, warn: () => {} } });
const permissions = await probe.request("permissions", {}, { timeoutMs: 10_000 });
await probe.terminate();
if (permissions?.accessibility !== true) {
  console.log(JSON.stringify({ stopped: "Accessibility is not granted to this process tree; nothing was requested.", permissions }));
  process.exit(2);
}

const model = await startFakeModel([]);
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
const overlays = () =>
  app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .filter((win) => !win.isDestroyed() && win.webContents.getURL().startsWith("data:text/html"))
      .map((win) => ({ bounds: win.getBounds(), visible: win.isVisible(), focusable: win.isFocusable(), focused: win.isFocused(), url: win.webContents.getURL() })),
  );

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

try {
  window = launchWindow();
  await waitFor(() => window.events.some((event) => event.event === "ready"), "fixture window ready");
  const ready = window.events.find((event) => event.event === "ready");
  const box = ready.box;
  const frame = ready.window;
  report.fixture = { box, window: frame };
  model.script.push(
    { toolCall: { id: "state1", name: "computer_use_get_app_state", arguments: { app: APP } } },
    {
      toolCall: {
        id: "teach1",
        name: "computer_use_highlight",
        arguments: { app: APP, x: box.x - frame.x, y: box.y - frame.y, width: box.width, height: box.height, text: NOTE },
      },
    },
    { toolCall: { id: "wait1", name: "computer_use_wait", arguments: { seconds: 5 } } },
    { toolCall: { id: "state2", name: "computer_use_get_app_state", arguments: { app: APP } } },
    { text: [DONE] },
  );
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
  ({ app, page } = await launchDesktop(fixture, "Orvlet teach"));
  page.on("pageerror", (error) => report.errors.push(error.message));
  await page.getByTestId("v4-composer-input").fill("Teach me to turn on Make text bold in the fixture window.");
  await page.getByTestId("v4-composer-input").press("Escape");
  await page.getByTestId("v4-composer-send").click();

  // Answer each per-app approval with Allow once. The overlay must not exist before the highlight
  // call is allowed, and must exist, over the real control, once it has been.
  let overlayAtApproval = null;
  let userActed = false;
  const deadline = Date.now() + 150_000;
  while (Date.now() < deadline) {
    const panel = page.getByTestId("permission-panel");
    if (await panel.count()) {
      const text = await panel.innerText();
      report.approvals.push(text.split("\n").slice(0, 6));
      assert.ok(text.includes(APP), `the approval names the app: ${text}`);
      if (/highlight/i.test(text) && overlayAtApproval === null) {
        overlayAtApproval = (await overlays()).filter((win) => decodeURIComponent(win.url).includes("From the agent")).length;
        assert.equal(overlayAtApproval, 0, "no outline before Allow once");
      }
      await approveOnceIfAsked(page);
    }
    // The operation indicator pill is also a data: window; the teach overlay carries the label.
    const shown = (await overlays()).filter((win) => decodeURIComponent(win.url).includes("From the agent"));
    if (shown.length && !userActed) {
      report.overlay = shown[0];
      userActed = true;
      // The user does the step now; the scripted model is inside computer_use_wait.
      window.child.stdin.write("toggle\n");
    }
    if (await page.getByText(DONE, { exact: true }).count()) break;
    await delay(300);
  }
  await page.getByText(DONE, { exact: true }).first().waitFor({ timeout: 30_000 });
  assert.ok(report.overlay, "the real overlay window appeared");
  const o = report.overlay;
  assert.equal(o.focusable, false, "overlay never takes focus");
  assert.equal(o.focused, false);
  const html = decodeURIComponent(o.url.slice(o.url.indexOf(",") + 1));
  assert.ok(html.includes("From the agent"), "fixed label shown");
  assert.ok(html.includes(NOTE), "note shown");
  // The overlay window is placed over the real control: the outlined region (box) sits inside it.
  assert.ok(o.bounds.x <= box.x + 1 && o.bounds.y <= box.y + 1 && o.bounds.x + o.bounds.width >= box.x + box.width - 1 && o.bounds.y + o.bounds.height >= box.y + box.height - 1,
    `overlay ${JSON.stringify(o.bounds)} covers the control ${JSON.stringify(box)}`);
  await check("The model's computer_use_highlight stopped at the per-app approval; after Allow once the real Electron overlay (non-focusable, labeled From the agent) covered the real control reported by AppKit");

  const changes = window.events.filter((event) => event.event === "changed");
  assert.equal(changes.length, 1, "only the user's one press reached the control");
  assert.equal(changes[0].on, true);
  report.toolResults = toolResults();
  assert.ok(report.toolResults.some((text) => text.includes("Nothing was clicked")), JSON.stringify(report.toolResults));
  const afterStates = report.toolResults.filter((text) => text.includes("Make text bold") && text.includes("Elements"));
  assert.ok(afterStates.length >= 2, "two app states were read");
  assert.match(afterStates[0], /CheckBox "Make text bold" value="0"/u, "the first read shows the unchecked box");
  assert.match(afterStates[afterStates.length - 1], /CheckBox "Make text bold" value="1"/u, afterStates[afterStates.length - 1]);
  await page.screenshot({ path: join(directory, "task.png") });
  await check("The model read the app after the user's step and saw the check box on; the fixture counted exactly one press (the user's), none from the highlight");
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  report.windowEvents ??= window?.events;
  report.toolResults ??= toolResults();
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
