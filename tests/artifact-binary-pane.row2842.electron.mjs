// Matched legacy/binary source-app artifact open. Scripted provider, actual Write and artifact pane.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, startScriptedModel } from "./fixtures/desktop-session.mjs";

const output = process.env.ORVLET_TEST_OUT_DIR || `/tmp/artifact-binary-pane-${process.pid}`;
await mkdir(output, { recursive: true });
const run = promisify(execFile);
const report = { startedAt: new Date().toISOString(), scope: "actual source Electron artifact open; scripted provider", errors: [], samples: [] };
let desktop, sampling = false, monitor;
const html = '<!doctype html><h1>Binary artifact transport</h1><script src="payload.js"></script>';
const payload = Buffer.from(`/*${"A".repeat(8 * 1024 * 1024)}*/\nwindow.row2842BinaryPayload = "actual-asset-loaded";`);
const model = await startScriptedModel(async (_text, body, offersTools) => {
  if (!offersTools) return { text: "Artifact transport task" };
  if (!body.messages.some(message => message.role === "tool")) return { toolCall: { id: "write-binary-artifact", name: "Write",
    arguments: { file_path: join(desktop.fixture.workspace, "transport.html"), content: html } } };
  return { text: "Artifact transport file ready." };
});
async function sample() {
  const { stdout } = await run("ps", ["-axo", "pid=,ppid=,rss="]);
  const rows = stdout.trim().split("\n").map(line => line.trim().split(/\s+/u).map(Number));
  const tree = new Set([desktop.app.process().pid]);
  for (let changed = true; changed;) {
    changed = false;
    for (const [pid, parent] of rows) if (tree.has(parent) && !tree.has(pid)) { tree.add(pid); changed = true; }
  }
  report.samples.push({ at: Date.now(), rssMiB: rows.filter(([pid]) => tree.has(pid)).reduce((sum, row) => sum + row[2] / 1024, 0),
    processes: rows.filter(([pid]) => tree.has(pid)).map(([pid, ppid, rss]) => ({ pid, ppid, rssMiB: rss / 1024 })) });
}
try {
  desktop = await launchDesktop({ modelPort: model.port, name: "artifact-binary-pane", watchdogMs: 240_000,
    extraEnv: { ORVLET_DISABLE_ORVLET_ENGINE: "1", ORVLET_DISABLE_FOUNDATION_MODELS_BRIDGE: "1" } });
  report.mainPid = desktop.app.process().pid;
  await writeFile(join(desktop.fixture.workspace, "payload.js"), payload);
  report.payload = { bytes: payload.length, sha256: createHash("sha256").update(payload).digest("hex") };
  const page = desktop.page;
  await page.getByTestId("v4-composer-input").fill("Write transport.html for the artifact transport check.");
  await page.getByTestId("v4-composer-send").click();
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (await page.getByText("Artifact transport file ready.", { exact: true }).count()) break;
    const allow = page.getByTestId("permission-panel").locator('[data-permission-option-kind="allowOnce"]');
    if (await allow.count()) { await allow.first().focus(); await allow.first().press("Enter"); }
    await delay(150);
  }
  assert.equal(await readFile(join(desktop.fixture.workspace, "transport.html"), "utf8"), html);
  if (!await page.getByTestId("open-artifact").count()) await page.locator('[data-testid^="chat-assistant-history-trigger"]').first().click();
  await page.getByTestId("open-artifact").first().waitFor({ timeout: 30_000 });
  await sample(); report.beforeOpenRssMiB = report.samples.at(-1).rssMiB;
  sampling = true; monitor = (async () => { while (sampling) { await sample(); await delay(100); } })();
  await page.getByTestId("open-artifact").first().click();
  await page.getByTestId("artifact-view").waitFor({ timeout: 60_000 });
  let marker;
  for (const deadline = Date.now() + 60_000; Date.now() < deadline;) {
    marker = await desktop.app.evaluate(async ({ webContents }) => {
      const guest = webContents.getAllWebContents().find(contents => contents.getURL().startsWith("orvlet-artifact://") && contents.getType() === "webview");
      return guest ? guest.executeJavaScript("window.row2842BinaryPayload") : null;
    });
    if (marker === "actual-asset-loaded") break;
    await delay(100);
  }
  assert.equal(marker, "actual-asset-loaded"); report.marker = marker;
  await delay(2000); sampling = false; await monitor;
  report.peakTreeRssMiB = Math.max(...report.samples.map(point => point.rssMiB));
  report.openIncreaseMiB = report.peakTreeRssMiB - report.beforeOpenRssMiB;
  await page.screenshot({ path: join(output, "artifact.png") }); report.passed = true;
} catch (error) { report.errors.push(error.stack || String(error)); process.exitCode = 1; }
finally {
  sampling = false; if (monitor) await monitor;
  if (desktop) await desktop.close(); model.close();
  report.completedAt = new Date().toISOString();
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2));
}
