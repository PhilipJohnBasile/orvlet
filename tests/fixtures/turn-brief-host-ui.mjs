// Real source desktop + ordinary Local Host task commands, with an isolated scripted provider.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { startBriefProvider } from "./turn-brief-provider.mjs";
import { startNativeBrief } from "./turn-brief-native.mjs";
const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");
let native;
const provider = await startBriefProvider((body) => native.generate(body));
const fixture = await createAcpHome(provider.port), directory = fixture.home;
await writeFile(join(directory, ".orvlet/v2/setting.json"), JSON.stringify({ chromiumHardwareAcceleration: false, settingsSyncFirstRunPromptHandled: true, lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }], recentProjects: [fixture.workspace] }));
const report = { directory, scope: "Actual Settings/task UI, Local Host, v4 command admission, runtime and durable SQLite; scripted normal turns and adverse brief calls", checks: [], requests: provider.requests, processes: [], errors: [], passed: false };
const logs = [];
let app, page, pid, sessionId;
function kill() { if (pid) { try { process.kill(-pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; } } }
const watchdog = setTimeout(kill, 240_000);
process.once("exit", kill);
async function waitFor(read, label, timeout = 30_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await read()) return; await delay(75); }
  throw Error(`Timed out: ${label}`);
}
async function launch() {
  const executablePath = process.env.ORVLET_PACKAGED_EXECUTABLE;
  app = await _electron.launch({ executablePath: executablePath || require("electron"), args: ["--use-mock-keychain", "--disable-gpu", ...(executablePath ? [] : [join(root, "packages/desktop")])], env: { ...fixture.env, ORVLET_LOCAL_RUNTIME_DETECTION: "off", ORVLET_DESKTOP_HOME_DIR: directory, ORVLET_DESKTOP_USER_DATA_DIR: join(directory, "electron-profile"), ORVLET_DESKTOP_SESSION_DATA_DIR: join(directory, "electron-session"), ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet turn briefs ${process.pid}`, ORVLET_HOME: join(directory, ".orvlet"), LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" }, timeout: 45_000 });
  pid = app.process().pid; report.processes.push(pid);
  app.process().stdout.on("data", (chunk) => logs.push(String(chunk)));
  app.process().stderr.on("data", (chunk) => logs.push(String(chunk)));
  page = await app.firstWindow(); page.setDefaultTimeout(20_000);
  page.on("pageerror", (error) => report.errors.push(error.message));
  await page.getByTestId("v4-composer-input").waitFor({ timeout: 45_000 });
}
async function quit() {
  const child = app.process();
  void app.evaluate(({ app }) => app.quit()).catch(() => {});
  await waitFor(() => child.exitCode !== null || child.signalCode !== null, "app exit");
  assert.equal(child.exitCode, 0); kill(); pid = undefined; app = undefined;
}
const latest = () => page.getByRole("region", { name: "Turn brief", exact: true }).last();
async function expandBrief() {
  const toggle = latest().getByTestId("turn-brief-toggle");
  if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
}
async function send(text) {
  provider.model.script.push({ text: [text] });
  await page.getByTestId("v4-composer-input").fill(`Record this exact result for the acceptance fixture: ${text}`);
  await page.getByTestId("v4-composer-input").press("Escape");
  await page.getByTestId("v4-composer-send").click();
  await page.getByText(text, { exact: true }).waitFor({ timeout: 45_000 });
  await latest().waitFor();
  sessionId = await page.locator("[data-session-id]").filter({ has: page.getByTestId("v4-composer-input") }).getAttribute("data-session-id");
  assert.ok(sessionId);
}
async function retry(mode) {
  await expandBrief();
  const before = provider.requests.length;
  provider.modes.push(mode);
  await latest().getByRole("button", { name: /^(Generate|Retry) brief$/u }).click();
  await waitFor(() => provider.requests.length > before, "brief request reached provider");
}
function records() {
  const db = new DatabaseSync(fixture.env.ORVLET_SESSION_DB_PATH, { readOnly: true });
  try {
    return { briefs: db.prepare("select data from session_entry where session_id = ? and type = 'runtime/turn_brief' order by time_created").all(sessionId).map((entry) => JSON.parse(entry.data)), usage: db.prepare("select id, status, input_tokens, output_tokens, provider_total_tokens, query_source from model_usage where session_id = ? and query_source = 'turn_brief'").all(sessionId), turns: db.prepare("select count(*) as count from turn_usage where session_id = ?").get(sessionId).count };
  } finally { db.close(); }
}
try {
  console.log("Turn brief acceptance directory:", directory);
  await launch();
  await send("First finished turn remains the final answer.");
  assert.equal(await latest().getByTestId("turn-brief-toggle").getAttribute("aria-expanded"), "false");
  assert.equal(await latest().getByRole("button", { name: "Generate brief", exact: true }).isVisible(), false);
  await latest().getByTestId("turn-brief-toggle").focus();
  await page.keyboard.press("Enter");
  const control = latest().getByRole("checkbox", { name: "Automatically brief future turns in this task" });
  assert.equal(await control.isChecked(), false);
  await delay(500); assert.equal(provider.requests.length, 0);
  report.checks.push("Default off makes no brief request; original final text is unchanged");

  await retry("success");
  await latest().getByText("Recorded the requested result without running tools.", { exact: true }).waitFor();
  assert.equal(provider.requests.length, 1);
  assert.equal(provider.requests[0].tools, 0); assert.equal(provider.requests[0].maxTokens, 256);
  assert.ok(provider.requests[0].inputCharacters <= 12_000);
  await latest().getByText(/12 input \/ 6 output tokens/u).waitFor();
  assert.equal(records().turns, 1);
  report.checks.push("Explicit Generate uses bounded tool-free request, actual tokens and separate durable result");

  await retry("failure");
  await latest().getByText(/could not be generated/u).waitFor();
  await retry("invalid");
  await latest().getByText("The model did not return one short line. Retry explicitly.", { exact: true }).waitFor();
  await retry("length");
  await latest().getByText("The brief did not finish normally. Retry explicitly.", { exact: true }).waitFor();
  const failedCount = provider.requests.length; await delay(500); assert.equal(provider.requests.length, failedCount);
  report.checks.push("Provider rejection, multiline and truncated output are visible failures; no feature retry loop");

  await retry("hold");
  await latest().getByTestId("turn-brief-toggle").click();
  assert.equal(await latest().getByTestId("turn-brief-toggle").getAttribute("aria-expanded"), "false");
  await latest().getByRole("button", { name: "Cancel brief", exact: true }).waitFor();
  await latest().getByRole("button", { name: "Cancel brief", exact: true }).click();
  await expandBrief();
  await latest().getByText("Turn brief cancelled. Retry explicitly.", { exact: true }).waitFor();
  provider.releaseHeld(); await delay(200);
  assert.equal(await page.getByText("LATE_RESULT_MUST_NOT_PUBLISH", { exact: true }).count(), 0);
  await retry("success");
  await latest().getByText("Recorded the requested result without running tools.", { exact: true }).waitFor();
  report.checks.push("Cancel is reachable and explicit Retry recovers; late held response cannot replace result");

  await control.click();
  await waitFor(() => control.isChecked(), "automatic preference enabled");
  provider.modes.push("success");
  await send("Second finished turn also remains unchanged.");
  await latest().getByText("Recorded the requested result without running tools.", { exact: true }).waitFor();
  assert.equal(records().turns, 2);
  report.checks.push("Task opt-in generates a brief for the next finished turn without adding a normal turn");

  await retry("hold");
  await latest().getByRole("button", { name: "Cancel brief", exact: true }).waitFor();
  const beforeRestart = provider.requests.length;
  await quit(); provider.releaseHeld();
  await launch();
  await page.locator(`[data-task-item-key*="${sessionId}"]`).first().click();
  await expandBrief();
  await latest().getByText("Generation was interrupted. Retry explicitly.", { exact: true }).waitFor();
  await page.getByRole("region", { name: "Turn brief", exact: true }).first().getByText("Recorded the requested result without running tools.", { exact: true }).waitFor();
  assert.equal(await latest().getByRole("checkbox", { name: "Automatically brief future turns in this task" }).isChecked(), true);
  await delay(300); assert.equal(provider.requests.length, beforeRestart);
  await page.locator('[data-testid^="v4-row-"]').getByText("Second finished turn also remains unchanged.", { exact: true }).waitFor();
  report.checks.push("Restart restores preference and ready history; abandoned pending attempt becomes interrupted without a model call");

  await latest().getByRole("checkbox", { name: "Automatically brief future turns in this task" }).click();
  await waitFor(async () => !(await latest().getByRole("checkbox", { name: "Automatically brief future turns in this task" }).isChecked()), "automatic preference disabled");
  await send("Third turn is intentionally not summarized automatically.");
  await delay(300); assert.equal(provider.requests.length, beforeRestart);
  report.checks.push("Opt-out persists and stops future automatic calls");
  if (process.argv.includes("--real")) {
    native = await startNativeBrief(root, directory);
    await retry("real");
    await waitFor(async () => (await latest().getByRole("button", { name: "Retry brief", exact: true }).count()) > 0, "native brief finished", 45_000);
    const result = records().briefs.at(-1);
    assert.equal(result.status, "ready", result.error);
    assert.ok(result.text && result.text.length <= 240 && !/[\r\n]/u.test(result.text));
    assert.ok(result.usage?.totalTokens > 0);
    report.native = native.evidence;
    report.checks.push("Actual cached MLX model generated the recap through the normal Host auxiliary-provider path (proxy maps fixture-model to the recorded native model ID)");
    await native.stop(); native = undefined;
  }
  const facts = records();
  assert.equal(facts.turns, 3); assert.equal(facts.briefs.length, provider.requests.length);
  assert.equal(facts.usage.length, provider.requests.length);
  assert.ok(facts.briefs.every((brief) => !Object.hasOwn(brief, "prompt")));
  report.durable = { attempts: facts.briefs.map(({ attemptId, status, providerId, modelId, usage }) => ({ attemptId, status, providerId, modelId, usage })), usage: facts.usage, turns: facts.turns };
  await page.screenshot({ path: join(directory, "turn-briefs.png"), fullPage: true });
  await quit();
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  if (page && !page.isClosed()) { await page.screenshot({ path: join(directory, "failure.png"), fullPage: true }).catch(() => {}); await writeFile(join(directory, "failure-ui.txt"), await page.locator("body").innerText().catch(() => "")); }
  throw error;
} finally {
  clearTimeout(watchdog); kill(); await native?.stop(); await provider.close();
  await writeFile(join(directory, "desktop.log"), logs.join(""));
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
  console.log("Turn brief receipt:", join(directory, "receipt.json"));
}
