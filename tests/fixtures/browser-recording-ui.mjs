// Real source Electron app in an isolated profile with a scripted OpenAI-compatible model on
// 127.0.0.1 (specs/browser-use.md, "Video recording status"; specs/present-deliverables.md): the
// model runs the control-browser recording API in the in-app browser on a new agent tab (approved
// once in the permission panel), the WebM lands in the workspace, `present` shows it, and opening it
// plays it in the side pane. ffprobe/ffmpeg confirm a VP8 WebM with a duration and changing frames.
// No voice, microphone, camera or screen capture of the Mac is used; only the IAB page is captured.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { chmod, mkdir, realpath, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");

// The page the in-app browser records: a button that changes the page, and content to scroll.
const page1 = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Recording fixture</title>
<style>body{margin:0;font:28px sans-serif;background:#fff;color:#111}#go{margin:40px;padding:20px 40px;font-size:28px;background:#1d4ed8;color:#fff;border:0}
.band{height:260px}.a{background:#dc2626}.b{background:#16a34a}.c{background:#f59e0b}</style>
<h1 id="title">Before click</h1><button id="go">Change</button><div class="band a"></div><div class="band b"></div><div class="band c"></div>
<script>document.getElementById('go').onclick=()=>{document.getElementById('title').textContent='After click';document.body.style.background='#111827';document.body.style.color='#fff'}</script></html>`;
const pageServer = createServer((_request, response) => {
  response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  response.end(page1);
});
await new Promise((resolve) => pageServer.listen(0, "127.0.0.1", resolve));
const pageUrl = `http://127.0.0.1:${pageServer.address().port}/`;

const recordingCode = `
const browserPluginRoot = process.env.ORVLET_PLUGIN_ROOT;
if (!browserPluginRoot) throw new Error("Browser plugin root is unavailable in the node_repl host");
const { join } = await import("node:path");
const { pathToFileURL } = await import("node:url");
const { setupBrowserRuntime } = await import(pathToFileURL(join(browserPluginRoot, "scripts", "browser-client.mjs")).href);
await setupBrowserRuntime({ globals: globalThis });
const browser = await agent.browsers.get("iab");
const tab = await browser.tabs.new();
await tab.goto(${JSON.stringify(pageUrl)});
const job = await tab.recording.start({
  viewport: { width: 640, height: 360 },
  fps: 15,
  maxDurationMs: 15000,
  settleMs: 400,
  showCursor: true,
  actions: [
    { type: "move", x: 120, y: 120, durationMs: 400 },
    { type: "click", selector: "#go", delayAfterMs: 700 },
    { type: "scroll", deltaY: 500, durationMs: 800 },
    { type: "wait", durationMs: 700 },
  ],
});
let status = job;
for (let i = 0; i < 160 && !["completed", "failed", "cancelled"].includes(status.phase); i++) {
  await new Promise((resolve) => setTimeout(resolve, 250));
  status = await tab.recording.status(job.id);
}
const final = await tab.recording.status(job.id, { outputPath: "recordings/demo.webm" });
nodeRepl.write(JSON.stringify({ phase: final.phase, artifact: final.artifact ?? null, error: final.error ?? null }));
`;

const toolNamesSeen = new Set();
let callId = 0;
const messagesOf = (body) => body.messages ?? [];
const lastUserText = (body) => JSON.stringify(messagesOf(body).filter((message) => message.role === "user").at(-1) ?? {});
const model = await startFakeModel([], {
  respond: (body) => {
    for (const tool of body.tools ?? []) toolNamesSeen.add(tool.function?.name);
    const last = messagesOf(body).at(-1);
    const user = lastUserText(body);
    if (user.includes("[[RECORD]]")) {
      if (last?.role === "user") return { toolCall: { id: `call_${(callId += 1)}`, name: "mcp__node_repl__js", arguments: { title: "Record the fixture page", code: recordingCode } } };
      const sent = JSON.stringify(messagesOf(body));
      // Present only after the recording call succeeded (its result names the completed WebM).
      const lastResult = JSON.stringify(last ?? {});
      if (last?.role === "tool" && !sent.includes('"name":"present"') && lastResult.includes("completed") && lastResult.includes("demo.webm"))
        return {
          toolCall: {
            id: `call_${(callId += 1)}`,
            name: "present",
            arguments: {
              summary: "A recording of the page before and after the button click.",
              deliverables: [{ title: "Browser recording", path: "recordings/demo.webm", kind: "file", action: "created" }],
            },
          },
        };
      return { text: ["Recorded the page."] };
    }
    return undefined;
  },
});
const fixture = await createAcpHome(model.port, undefined, { modelProperties: { promptProfile: "full", contextWindow: 200000, inputFormat: { supportsText: true, supportsImage: true } } });
const directory = fixture.home;
// Chromium profile folders by their real path (TMPDIR may be a short symlink for the agent socket).
const realDirectory = await realpath(directory);

// Shell isolation: a fake gh first on PATH and in the profile's shell files; zsh reads only this home.
const bin = join(directory, "bin");
await mkdir(bin, { recursive: true });
await writeFile(join(bin, "gh"), "#!/bin/sh\necho 'gh is not available in this fixture' >&2\nexit 1\n");
await chmod(join(bin, "gh"), 0o755);
const ghConfig = join(directory, ".config", "gh");
await mkdir(ghConfig, { recursive: true });
for (const file of [".zprofile", ".zshrc"]) {
  await writeFile(join(directory, file), `export PATH="${bin}:$PATH"\nexport GH_CONFIG_DIR="${ghConfig}"\n`);
}
// A fresh profile: no settingsSyncFirstRunPromptHandled, so first-run onboarding is expected.
const settingsPath = join(directory, ".orvlet/v2/setting.json");
await writeFile(
  settingsPath,
  JSON.stringify({
    chromiumHardwareAcceleration: true,
    computerUseEnabled: false,
    browserUseChromeEnabled: false,
    voiceWakeWordEnabled: false,
    voiceConversationApprovals: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
    recentProjects: [fixture.workspace],
  }),
);

const output = process.env.ORVLET_FIXTURE_OUTPUT || directory;
const report = { directory, output, checks: [], errors: [], logs: [], passed: false, phase: "prepared" };
let app, page, pid;
function kill() {
  if (!pid) return;
  try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch {} }
}
process.once("exit", kill);
const watchdog = setTimeout(() => { report.failure = `watchdog during ${report.phase}`; void writeReport().finally(() => { kill(); process.exit(124); }); }, 300_000);
async function writeReport() { await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2)); }
async function phase(name) { report.phase = name; console.log("phase:", name); await writeReport(); }
async function waitFor(read, label, timeout = 30_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await read(); if (value) return value; await delay(100); }
  throw Error(`Timed out: ${label}`);
}
async function approveWhileRunning(doneText, timeout = 120_000) {
  const end = Date.now() + timeout;
  let approvals = 0;
  while (Date.now() < end) {
    if (await page.getByText(doneText, { exact: true }).count()) return approvals;
    const option = page.getByTestId("permission-panel").locator('[data-permission-option-kind="allowOnce"]');
    if (await option.count()) {
      await option.first().focus();
      await option.first().press("Enter");
      approvals += 1;
      await delay(300);
    }
    await delay(150);
  }
  throw Error(`Timed out waiting for "${doneText}"`);
}
async function send(text) {
  const composer = page.getByTestId("v4-composer-input");
  await composer.click();
  await composer.fill(text);
  await page.getByTestId("v4-composer-send").click();
}

try {
  await phase("launch");
  app = await _electron.launch({
    executablePath: require("electron"),
    args: ["--use-mock-keychain", join(root, "packages/desktop")],
    env: {
      ...fixture.env,
      PATH: `${bin}:${fixture.env.PATH}`,
      ZDOTDIR: directory,
      HISTFILE: join(directory, ".zsh_history"),
      GH_CONFIG_DIR: ghConfig,
      ORVLET_DISABLE_FOUNDATION_MODELS_BRIDGE: "1",
      ORVLET_DESKTOP_HOME_DIR: directory,
      ORVLET_DESKTOP_USER_DATA_DIR: join(realDirectory, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(realDirectory, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet browser recording ${process.pid}`,
      ORVLET_HOME: join(directory, ".orvlet"),
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    },
    timeout: 60_000,
  });
  pid = app.process().pid;
  report.pid = pid;
  if (process.env.ORVLET_FIXTURE_PID_FILE) await writeFile(process.env.ORVLET_FIXTURE_PID_FILE, String(pid));
  const fullLogs = [];
  globalThis.__fullLogs = fullLogs;
  app.process().stdout.on("data", (chunk) => fullLogs.push(String(chunk)));
  app.process().stderr.on("data", (chunk) => fullLogs.push(String(chunk)));
  page = await app.firstWindow();
  page.setDefaultTimeout(30_000);
  page.on("pageerror", (error) => report.errors.push(error.message));

  await page.getByTestId("v4-composer-input").waitFor({ timeout: 45_000 });
  // Browser recording in the in-app browser, presented and played.
  await phase("recording");
  // The task's side pane is open, so the agent's browser tab is shown while it records.
  await page.getByTestId("side-pane-toggle").filter({ visible: true }).first().click();
  await delay(500);
  await send("Record the fixture page [[RECORD]]");
  const approvals = await approveWhileRunning("Recorded the page.", 180_000);
  report.recordingApprovals = approvals;
  await writeFile(
    join(output, "recording-requests.json"),
    JSON.stringify(
      model.turnRequests.filter((body) => lastUserText(body).includes("[[RECORD]]")).map((body) => messagesOf(body).slice(-3)),
      (_key, value) => (typeof value === "string" && value.length > 2000 ? `${value.slice(0, 2000)}…(${value.length})` : value),
      2,
    ),
  );
  report.toolNamesSeen = [...toolNamesSeen].sort();
  assert.ok(toolNamesSeen.has("mcp__node_repl__js"), `node_repl offered: ${[...toolNamesSeen].join(",")}`);
  const toolResult = JSON.stringify(model.turnRequests.map((body) => messagesOf(body).filter((message) => message.role === "tool")));
  report.recordingToolResult = /\{\\"phase\\":[^}]*\}[^}]*\}/u.exec(toolResult)?.[0]?.slice(0, 600);
  const webm = join(fixture.workspace, "recordings", "demo.webm");
  const webmStat = await stat(webm);
  assert.ok(webmStat.size > 1000, `WebM size ${webmStat.size}`);
  const probe = JSON.parse(
    (await exec("ffprobe", ["-v", "error", "-count_frames", "-show_entries", "stream=codec_name,width,height,nb_read_frames:format=duration,format_name", "-of", "json", webm])).stdout,
  );
  report.ffprobe = probe;
  const stream = probe.streams[0];
  assert.equal(stream.codec_name, "vp8");
  assert.equal(stream.width, 640);
  assert.equal(stream.height, 360);
  assert.ok(Number(stream.nb_read_frames) >= 10, `frames ${stream.nb_read_frames}`);
  assert.ok(Number(probe.format.duration) > 1, `the WebM has a duration: ${probe.format.duration}`);
  // The captured page changes over the recording (white page, then the dark page after the click).
  const gray = (await exec("ffmpeg", ["-v", "error", "-i", webm, "-vf", "scale=32:18,format=gray", "-f", "rawvideo", "-"], { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 })).stdout;
  const frameSize = 32 * 18;
  const means = [];
  for (let offset = 0; offset + frameSize <= gray.length; offset += frameSize) {
    let sum = 0;
    for (let index = offset; index < offset + frameSize; index += 1) sum += gray[index];
    means.push(Math.round(sum / frameSize));
  }
  report.frameMeans = { first: means[0], last: means.at(-1), min: Math.min(...means), max: Math.max(...means), count: means.length };
  assert.ok(Math.max(...means) - Math.min(...means) > 40, `frames change: ${JSON.stringify(report.frameMeans)}`);
  report.checks.push(`Recording: ${webmStat.size}-byte VP8 WebM ${stream.width}x${stream.height}, ${stream.nb_read_frames} frames, ${probe.format.duration}s, brightness ${report.frameMeans.max}→${report.frameMeans.min}; ${approvals} approval(s)`);

  // The deliverables card opens the recording, which plays in the side pane.
  await phase("playback");
  // The deliverables card sits in the turn's work history, which may be collapsed.
  let expandTries = 0;
  await waitFor(async () => {
    const button = page.getByRole("button", { name: "Open Browser recording" }).filter({ visible: true }).first();
    if (await button.count()) return button.click({ timeout: 2_000 }).then(() => true, () => false);
    if (expandTries < 3) {
      expandTries += 1;
      await page.getByText(/^Worked for/u).last().click().catch(() => {});
      await delay(800);
    }
    return false;
  }, "open the presented recording", 30_000);
  const video = page.locator("video").filter({ visible: true }).first();
  await video.waitFor({ timeout: 20_000 });
  await waitFor(() => video.evaluate((element) => element.readyState >= 2 && element.duration > 0), "video metadata", 20_000);
  const playback = await video.evaluate(async (element) => {
    element.muted = true;
    await element.play();
    await new Promise((resolve) => setTimeout(resolve, 1200));
    return { duration: element.duration, currentTime: element.currentTime, width: element.videoWidth, height: element.videoHeight, paused: element.paused };
  });
  report.playback = playback;
  assert.ok(playback.currentTime > 0.3, JSON.stringify(playback));
  assert.equal(playback.width, 640);
  await page.screenshot({ path: join(output, "recording-playback.png") });
  report.checks.push(`Playback: the presented WebM played in the side pane (${playback.width}x${playback.height}, advanced to ${playback.currentTime.toFixed(2)}s)`);

  report.passed = true;
  await phase("passed");
} catch (error) {
  report.failure = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
  if (page) await page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
  await writeReport();
  console.error(report.failure);
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  if (app) {
    const quit = app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {});
    await Promise.race([quit, delay(5_000)]);
  }
  kill();
  pageServer.close();
  await model.close();
  await writeFile(join(output, "electron-logs.txt"), (globalThis.__fullLogs ?? []).join(""));
  await writeReport();
  console.log(JSON.stringify({ passed: report.passed, checks: report.checks, failure: report.failure ?? null }, null, 2));
}
