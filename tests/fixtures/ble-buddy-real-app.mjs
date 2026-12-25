// Real-app acceptance of the hardware buddy (specs/ble-hardware-buddy.md) with everything real except
// the radio: the source desktop (isolated profile, mock keychain) starts the helper from its normal
// development path, packages/desktop/resources/ble-buddy/orvlet-ble-buddy, through Main's own
// spawnBuddyProcess. For this run that path holds a scripted stand-in that speaks the helper's JSON
// line protocol (it reports one device, records every command Main writes, and notifies button
// presses the fixture queues), so CoreBluetooth and the Bluetooth permission are never touched.
// Checked: Settings → General → Hardware buddy (switch, Scan, Connect, Disconnect state), the
// status Main writes for a task waiting for approval, the open button bringing that task forward,
// an old firmware's approve press being ignored (the approval stays pending until the Mac answers),
// turning the buddy off stopping the helper, and the saved device reconnecting at the next start.
// The real helper binary must not be at that path (prepare:ble-buddy); the fixture refuses to
// overwrite it and removes its stand-in afterwards. Run: pnpm exec tsx scripts/verify-ble-buddy-real-app.mjs
import assert from "node:assert/strict";
import { access, chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { approveOnceIfAsked, launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const helperDir = join(root, "packages/desktop/resources/ble-buddy");
const helperPath = join(helperDir, "orvlet-ble-buddy");
const DEVICE = "0B2C4D6E-8F10-4A12-B314-516171819202";
const exists = (path) => access(path).then(() => true, () => false);
assert.equal(await exists(helperPath), false, `Move the built helper away first; this run uses a stand-in at ${helperPath}`);

const model = await startFakeModel([]);
const fixture = await createAcpHome(model.port);
const directory = fixture.home;
// Playwright owns the debugging port; the development default 9229 may be taken by another process.
fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
const target = join(fixture.workspace, "buddy-approved.txt");
model.script.push(
  { text: ["Other task done."] },
  { toolCall: { id: "write_buddy", name: "Write", arguments: { file_path: target, content: "approved on the Mac\n" } } },
  { text: ["Buddy task finished."] },
);
const inputLog = join(directory, "helper-input.jsonl");
const buttonQueue = join(directory, "helper-buttons.jsonl");
const report = { directory, scope: "Source desktop, real Main helper process path and Settings; scripted helper instead of CoreBluetooth; no board, no Bluetooth permission.", checks: [], errors: [], passed: false };
let app, page;

// The stand-in helper: same stdin commands and stdout events as packages/desktop/native/ble-buddy.
const standIn = `#!${process.execPath}
const { appendFileSync, readFileSync, existsSync } = process.getBuiltinModule("node:fs");
const log = ${JSON.stringify(inputLog)}, queue = ${JSON.stringify(buttonQueue)};
const out = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
appendFileSync(log, JSON.stringify({ started: process.pid }) + "\\n");
out({ event: "state", bluetooth: "poweredOn" });
process.on("SIGTERM", () => { appendFileSync(log, JSON.stringify({ terminated: process.pid }) + "\\n"); process.exit(0); });
let sent = 0;
const timer = setInterval(() => {
  if (!existsSync(queue)) return;
  const lines = readFileSync(queue, "utf8").split("\\n").filter(Boolean);
  for (const line of lines.slice(sent)) out({ event: "button", action: line });
  sent = lines.length;
}, 100);
process.getBuiltinModule("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  appendFileSync(log, line + "\\n");
  const command = JSON.parse(line);
  if (command.cmd === "scan") { out({ event: "device", id: ${JSON.stringify(DEVICE)}, name: "Orvlet Buddy (scripted)", rssi: -42 }); setTimeout(() => out({ event: "scan-done" }), 300); }
  if (command.cmd === "connect") out({ event: "connected", id: command.id, name: "Orvlet Buddy (scripted)" });
  if (command.cmd === "disconnect") out({ event: "disconnected" });
  if (command.cmd === "quit") { appendFileSync(log, JSON.stringify({ quit: process.pid }) + "\\n"); process.exit(0); }
}).on("close", () => { clearInterval(timer); appendFileSync(log, JSON.stringify({ stdinClosed: process.pid }) + "\\n"); process.exit(0); });
`;

const commands = async () =>
  (await readFile(inputLog, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
const statuses = async () => (await commands()).filter((command) => command.cmd === "status");
async function check(name) {
  report.checks.push(name);
  console.log(JSON.stringify({ check: name }));
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
}
const pane = () => page.locator("[data-session-id]").filter({ has: page.getByTestId("v4-composer-input") });
async function submit(text) {
  await page.getByTestId("v4-composer-input").fill(text);
  await page.getByTestId("v4-composer-input").press("Escape");
  await page.getByTestId("v4-composer-send").click();
}
async function buddySettings() {
  await page.getByTestId("task-settings-button").click();
  await page.getByRole("button", { name: "General", exact: true }).click().catch(() => undefined);
  await page.getByTestId("settings-ble-buddy").waitFor();
}
const settingsBack = async () => {
  await page.getByTestId("settings-back-button").click();
  await page.getByTestId("v4-composer-input").waitFor();
};

try {
  await mkdir(helperDir, { recursive: true });
  await writeFile(helperPath, standIn);
  await chmod(helperPath, 0o755);
  await writeFile(
    join(directory, ".orvlet/v2/setting.json"),
    JSON.stringify({
      chromiumHardwareAcceleration: false,
      settingsSyncFirstRunPromptHandled: true,
      memoryEnabled: false,
      lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
      recentProjects: [fixture.workspace],
    }),
  );
  ({ app, page } = await launchDesktop(fixture, "Orvlet buddy"));
  page.on("pageerror", (error) => report.errors.push(error.message));
  await delay(1_500);
  assert.equal(await exists(inputLog), false, "nothing starts while the buddy is off");

  await buddySettings();
  const buddySwitch = page.getByTestId("settings-ble-buddy");
  assert.equal(await buddySwitch.getAttribute("aria-checked"), "false", "off by default");
  await buddySwitch.click();
  await page.getByRole("button", { name: "Scan", exact: true }).waitFor();
  await delay(1_000);
  assert.equal(await exists(inputLog), false, "turning it on does not start the helper; Scan does");
  await page.getByRole("button", { name: "Scan", exact: true }).click();
  await page.getByText("Orvlet Buddy (scripted)", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page.getByRole("button", { name: "Disconnect", exact: true }).waitFor();
  await page.screenshot({ path: join(directory, "settings-connected.png") });
  assert.deepEqual((await commands()).filter((command) => command.cmd).map((command) => command.cmd).slice(0, 2), ["scan", "connect"]);
  const saved = JSON.parse(await readFile(join(directory, ".orvlet/v2/setting.json"), "utf8"));
  assert.equal(saved.bleBuddyEnabled, true);
  assert.equal(saved.bleBuddyDeviceId, DEVICE);
  await check("Settings → General → Hardware buddy: off by default; on + Scan starts Main's helper process, lists the device; Connect saves it");
  await settingsBack();

  // Another task first, so a different task can be in front when the device's button is pressed.
  await submit("Buddy other task.");
  await page.getByText("Other task done.", { exact: true }).waitFor({ timeout: 60_000 });
  const otherTask = await pane().getAttribute("data-session-id");
  await submit("/new");
  await waitFor(async () => (await pane().getAttribute("data-session-id")) === "draft", "a new draft");
  await submit("Buddy approval task.");
  await page.getByTestId("permission-panel").waitFor({ timeout: 60_000 });
  const waitingTask = await pane().getAttribute("data-session-id");
  await waitFor(async () => (await statuses()).some((status) => status.mood === "waiting" && status.needsYou === 1), "waiting status written to the device");
  report.waitingStatus = (await statuses()).find((status) => status.mood === "waiting");
  await check(`Main writes the waiting status to the connected device: ${JSON.stringify(report.waitingStatus)}`);

  await page.locator(`[data-task-item-key*="${otherTask}"]`).first().click();
  await waitFor(async () => (await pane().getAttribute("data-session-id")) === otherTask, "the other task in front");
  await writeFile(buttonQueue, "open\n");
  await waitFor(async () => (await pane().getAttribute("data-session-id")) === waitingTask, "the open button shows the task needing attention");
  await page.getByTestId("permission-panel").waitFor();
  await check("The device's open button brings the task waiting for approval forward");

  await writeFile(buttonQueue, "open\napprove\ndeny\n");
  await delay(1_500);
  assert.equal(await page.getByTestId("permission-panel").count(), 1, "the approval is still pending");
  assert.equal(await exists(target), false, "nothing was approved from the device");
  assert.equal(model.turnRequests.length, 2);
  await check("An approve or deny press (old firmware) is ignored: the approval stays pending and nothing is written");

  assert.equal(await approveOnceIfAsked(page), true);
  await page.getByText("Buddy task finished.", { exact: true }).waitFor({ timeout: 60_000 });
  assert.equal(await readFile(target, "utf8"), "approved on the Mac\n");
  await waitFor(async () => {
    const last = (await statuses()).at(-1);
    return last && last.needsYou === 0 && last.mood !== "waiting";
  }, "status after the Mac approved");
  report.finalStatus = (await statuses()).at(-1);
  await check("Approving on the Mac finishes the task and the device status leaves waiting");

  report.firstExit = await quitDesktop(app);
  app = undefined;
  await waitFor(async () => (await commands()).some((entry) => entry.stdinClosed || entry.quit), "the helper exits with Main");
  const before = (await commands()).length;
  ({ app, page } = await launchDesktop(fixture, "Orvlet buddy restart"));
  await waitFor(async () => (await commands()).slice(before).some((command) => command.cmd === "connect" && command.id === DEVICE), "the saved device reconnects at start");
  assert.ok(!(await commands()).slice(before).some((command) => command.cmd === "scan"), "no scan at start");
  await check("After a restart the saved device reconnects without a scan");

  await buddySettings();
  const restarted = (await commands()).slice(before).find((entry) => entry.started)?.started;
  assert.ok(Number.isInteger(restarted), "the restarted helper reported its pid");
  await page.getByTestId("settings-ble-buddy").click();
  await waitFor(async () => (await page.getByTestId("settings-ble-buddy").getAttribute("aria-checked")) === "false", "buddy switched off");
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  await waitFor(() => !alive(restarted), "turning the buddy off stops the helper process");
  report.offEvents = (await commands()).slice(before).filter((entry) => entry.quit || entry.stdinClosed || entry.terminated || entry.cmd === "quit");
  await check("Turning the buddy off stops the helper");
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  if (page && !page.isClosed()) await page.screenshot({ path: join(directory, "failure.png") }).catch(() => {});
} finally {
  if (app) report.exitCode = await quitDesktop(app).catch((error) => String(error));
  await model.close();
  await rm(helperPath, { force: true });
  report.commands = await commands();
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ complete: true, passed: report.passed, checks: report.checks.length, receipt: join(directory, "receipt.json") }));
}
if (!report.passed) process.exitCode = 1;
