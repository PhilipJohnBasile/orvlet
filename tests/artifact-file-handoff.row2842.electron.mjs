// Matched legacy/binary source-app artifact open. Scripted provider, actual Write and artifact pane.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, writeFile, readFile, readdir, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, startScriptedModel } from "./fixtures/desktop-session.mjs";

const output = process.env.ORVLET_TEST_OUT_DIR || `/tmp/artifact-file-handoff-${process.pid}`;
await mkdir(output, { recursive: true });
const run = promisify(execFile);
const report = { startedAt: new Date().toISOString(), scope: "actual source Electron artifact open; scripted provider", errors: [], samples: [] };
const expectHandoff = process.env.ORVLET_EXPECT_FILE_HANDOFF === "1";
let desktop, desktopProcess, sampling = false, monitor;
async function findFiles(root) {
  const files = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) files.push(...await findFiles(path));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}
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
  desktopProcess = desktop.app.process();
  report.mainPid = desktopProcess.pid;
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
  const sourceRoot = join(desktop.home, ".orvlet/artifacts/v1");
  const cacheRoot = await desktop.app.evaluate(({ app }) => app.getPath("userData"));
  const sources = (await findFiles(sourceRoot)).filter(path => path.endsWith(`/objects/${report.payload.sha256}`));
  const cached = (await findFiles(join(cacheRoot, "artifact-mounts"))).filter(path => path.endsWith("/payload.js"));
  assert.equal(sources.length, 1); assert.equal(cached.length, 1);
  const source = await stat(sources[0]); const cache = await stat(cached[0]);
  const cacheHash = createHash("sha256").update(await readFile(cached[0])).digest("hex");
  assert.equal(cacheHash, report.payload.sha256);
  report.fileHandoff = { expected: expectHandoff, sourcePath: sources[0], cachePath: cached[0],
    source: { dev: source.dev, ino: source.ino, nlink: source.nlink, bytes: source.size },
    cache: { dev: cache.dev, ino: cache.ino, nlink: cache.nlink, bytes: cache.size }, cacheHash,
    sameInode: source.dev === cache.dev && source.ino === cache.ino };
  assert.equal(report.fileHandoff.sameInode, expectHandoff);
  report.pageErrors = [...desktop.pageErrors]; assert.deepEqual(report.pageErrors, []);
  report.fixtureHome = desktop.home;
  await page.screenshot({ path: join(output, "artifact.png") }); report.passed = true;
} catch (error) { report.errors.push(error.stack || String(error)); process.exitCode = 1; }
finally {
  sampling = false; if (monitor) await monitor;
  if (desktop) { await desktop.close(); report.exitCode = desktopProcess.exitCode; } model.close();
  report.completedAt = new Date().toISOString();
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2));
}
