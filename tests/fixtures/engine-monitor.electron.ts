import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow, ipcMain } from "electron";
import { createSettingService } from "../../packages/services/src/setting/settingService.js";
import { buildOrvletEngineOptions, createOrvletEngineSupervisor } from "../../packages/desktop/src/main/orvletEngine.js";
const directory = process.env.ORVLET_MONITOR_FIXTURE_DIR!;
const home = process.env.ORVLET_DESKTOP_HOME_DIR!;
const executable = process.env.ORVLET_MONITOR_FIXTURE_ENGINE!;
assert.ok(directory && home && home.startsWith(directory) && executable);
app.setPath("userData", join(home, "chromium"));
const settings = createSettingService();
const supervisor = createOrvletEngineSupervisor({
  executablePath: executable, env: process.env,
  logger: { info: console.error, warn: console.error },
  engineOptions: async () => buildOrvletEngineOptions(await settings.get(), join(home, "data"), home),
});
let window: BrowserWindow;
let failNext = false;
const reads: { time: number; limit: number }[] = [];
const revealed: string[] = [];
const snapshots: Record<string, unknown> = {};
ipcMain.handle("monitor:read", async (_event, limit) => {
  assert.ok(Number.isInteger(limit) && limit >= 0 && limit <= 500);
  reads.push({ time: Date.now(), limit });
  if (failNext) { failNext = false; throw new Error("Fixture monitor transport interruption"); }
  return supervisor.monitor(limit);
});
ipcMain.handle("monitor:reveal", (_event, path) => { revealed.push(path); });
ipcMain.handle("monitor:settings", () => settings.get());
async function evaluate(source: string) {
  return window.webContents.executeJavaScript(source, true);
}
async function until(check: () => Promise<boolean>, description: string, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await check()) return; await delay(50); }
  throw new Error(`Timed out: ${description}; ${await evaluate("document.body.innerText.slice(-3000)")}`);
}
const selector = (id: string) => `[data-testid="${id}"]`;
async function text(id: string): Promise<string> {
  return evaluate(`document.querySelector(${JSON.stringify(selector(id))})?.textContent ?? ''`);
}
async function attribute(id: string, name: string): Promise<string> {
  return evaluate(`document.querySelector(${JSON.stringify(selector(id))})?.getAttribute(${JSON.stringify(name)}) ?? ''`);
}
async function click(id: string) {
  await evaluate(`document.querySelector(${JSON.stringify(selector(id))}).click()`);
}
async function field(id: string, value: string) {
  await evaluate(`(() => {
    const input = document.querySelector(${JSON.stringify(selector(id))});
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
}
async function main() {
  const hash = () => readFile(executable).then(bytes => createHash("sha256").update(bytes).digest("hex"));
  const engineSHA256 = await hash();
  await settings.update({
    orvletModelsDirectory: join(home, "managed"),
    orvletModelLibraryFolders: [{ id: "mlx", path: "/private/tmp/orvlet-parity-fixtures/library-a/qwen3-0.6b-mlx" }],
  });
  await app.whenReady();
  window = new BrowserWindow({ show: false, width: 1250, height: 1100, backgroundColor: "#161616",
    webPreferences: { preload: join(directory, "preload.js"), sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  await window.loadFile(join(directory, "index.html"));
  window.showInactive();
  await until(async () => (await text("engine-monitor-state")).includes("not running"), "stopped monitor");
  await until(async () => (await attribute("engine-lan-sharing-switch", "aria-checked")) === "false", "LAN sharing card with a local interface");
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(selector("engine-lan-sharing-switch"))})?.disabled`), false);
  assert.match(await text("engine-lan-sharing"), /Anyone on this network who has the key/u);
  await click("engine-lan-sharing-switch");
  await until(async () => (await attribute("engine-lan-sharing-switch", "aria-checked")) === "true", "fixture LAN sharing start action");
  assert.match(await text("engine-lan-sharing"), /http:\/\/192\.0\.2\.20:47832\/v1/u);
  assert.match(await text("engine-lan-sharing"), /192\.0\.2\.30/u);
  assert.match(await text("engine-lan-sharing"), /Advertised with Bonjour as _orvlet\._tcp/u);
  await click("engine-lan-sharing-stop");
  await until(async () => (await attribute("engine-lan-sharing-switch", "aria-checked")) === "false", "fixture LAN sharing stop action");
  snapshots.lanSharingCard = { started: true, stopped: true, fixtureAddressesOnly: true };
  await delay(2200);
  assert.notEqual(supervisor.state().process, "running");
  assert.ok(reads.length >= 2);
  snapshots.stopped = await supervisor.monitor();
  const model = (await supervisor.listModels()).find(m => m.id.startsWith("library/mlx/"))!;
  assert.ok(model);
  await supervisor.load(model.id, 4096);
  await until(async () => (await text("engine-monitor-state")).includes(model.name), "loaded model shown");
  const endpoint = await supervisor.endpoint();
  const base = endpoint.baseUrl.replace(/\/v1\/?$/, "");
  const marker = "MONITOR_PRIVATE_PROMPT_7F29C1";
  const request = async (body: object) => fetch(`${base}/v1/chat/completions`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${endpoint.token}` },
    body: JSON.stringify(body), signal: AbortSignal.timeout(60_000),
  });
  const generated = await request({ model: model.id, messages: [{ role: "user", content: `${marker} Count from one to fifty. /no_think` }], temperature: 0, max_tokens: 8 });
  assert.equal(generated.status, 200);
  const completion = await generated.json();
  assert.equal(completion.usage.completion_tokens, 8);
  const invalid = await request({ model: model.id, messages: [] });
  assert.equal(invalid.status, 400);
  await invalid.text();
  await until(async () => (await text("engine-monitor-recent")).includes("400"), "refusal in recent requests");
  await until(async () => (await text("engine-monitor-log-box")).includes("request"), "native request log");
  const active = await supervisor.monitor(500);
  assert.ok(active.snapshot?.metrics.totals.completed);
  assert.ok(active.snapshot?.metrics.totals.rejected);
  assert.ok(active.snapshot?.status.model);
  snapshots.active = active;
  const metadata = JSON.stringify(active);
  assert.ok(!metadata.includes(marker));
  assert.ok(!metadata.includes(endpoint.token));
  assert.ok(!(await evaluate("document.body.innerText")).includes(marker));
  assert.match(await text("engine-monitor-rate"), /tok\/s/);
  await field("engine-monitor-log-filter", "NO_MATCH_7F29C1");
  await until(async () => (await text("engine-monitor-log-box")).includes("No log entries match"), "log filter");
  await field("engine-monitor-log-filter", "request");
  await until(async () => !(await text("engine-monitor-log-box")).includes("No log entries match"), "request filter");
  await field("engine-monitor-log-filter", "");
  await evaluate(`document.querySelector('[data-testid="engine-monitor-log-level"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))`);
  await until(async () => evaluate("Array.from(document.querySelectorAll('[role=option]')).some(o => o.textContent === 'Errors')"), "level options");
  await evaluate("Array.from(document.querySelectorAll('[role=option]')).find(o => o.textContent === 'Errors').click()");
  await until(async () => (await text("engine-monitor-log-box")).includes("No log entries match"), "errors filter excludes info and warning entries");
  await evaluate(`document.querySelector('[data-testid="engine-monitor-log-level"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))`);
  await until(async () => evaluate("Array.from(document.querySelectorAll('[role=option]')).some(o => o.textContent === 'All levels')"), "all-level option");
  await evaluate("Array.from(document.querySelectorAll('[role=option]')).find(o => o.textContent === 'All levels').click()");
  await field("engine-monitor-log-filter", "request");
  await click("engine-monitor-log-stats");
  assert.match(await text("engine-monitor-log-box"), /chat\/completions/);
  const requestTime = active.snapshot!.logs.find(entry => entry.event === "request")!.time;
  const localTime = await evaluate(`new Date(${JSON.stringify(requestTime)}).toLocaleTimeString()`);
  assert.ok((await text("engine-monitor-log-box")).includes(localTime), "Request stats keep local clock");
  await click("engine-monitor-reveal-log");
  await until(async () => revealed.length === 1, "reveal dispatch");
  assert.equal(revealed[0], active.snapshot?.logFile);
  await click("engine-monitor-log-follow");
  const followStarted = reads.length;
  await delay(2400);
  assert.ok(reads.length >= followStarted + 2, "Follow reads at one-second cadence");
  await click("fixture-tab");
  await delay(200);
  const paused = reads.length;
  await delay(2400);
  assert.equal(reads.length, paused, "Inactive tab stops monitor reads");
  await click("fixture-tab");
  await until(async () => reads.length > paused, "active tab resumes");
  failNext = true;
  await until(async () => (await text("engine-monitor-error")).includes("transport interruption"), "visible failed read");
  await delay(200);
  const failed = reads.length;
  await delay(2300);
  assert.equal(reads.length, failed, "No automatic retry after failure");
  await click("engine-monitor-retry");
  await until(async () => (await text("engine-monitor-error")) === "", "explicit retry recovers");
  await supervisor.unload();
  await until(async () => (await text("engine-monitor-state")).includes("No model loaded"), "unloaded model shown");
  snapshots.unloaded = await supervisor.monitor();
  await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  await delay(200);
  await writeFile(join(directory, "monitor.png"), (await window.webContents.capturePage()).toPNG());
  assert.equal(await hash(), engineSHA256);
  await writeFile(join(directory, "receipt.json"), JSON.stringify({ verified: true, engineSHA256, model: model.id,
    generatedTokens: completion.usage.completion_tokens, refusedStatus: invalid.status, reads, snapshots, revealed,
    scope: "Actual EngineMonitorTab/EngineLogTail, real Main supervisor and native model/API. LAN card is disabled fixture data; injected transport failure tests Retry. Reveal callback is captured, not Finder. No packaged navigation or CPU/GPU utilization claim.",
  }, null, 2));
}
main().then(async () => { await supervisor.dispose(); window?.destroy(); app.exit(0); }).catch(async error => {
  console.error(error); await supervisor.dispose(); window?.destroy(); app.exit(1);
});
