// Opt-in real Electron acceptance on macOS for row 367 (specs/terminal-handoff-after-quit.md):
// with Keep terminals running after quit on, a task is opened in the terminal (task menu), the user
// starts a turn in the Orvlet TUI, Orvlet quits before the scripted model answers, the turn finishes
// while Orvlet is closed, and after a relaunch the task shows the restored handoff banner; Take back
// control ends the TUI and the desktop shows the answer that arrived while it was closed.
// Run (one Electron at a time, isolated HOME, mock keychain, scripted local model only):
//   ORVLET_FIXTURE_OUTPUT=<dir> pnpm exec tsx tests/fixtures/terminal-handoff-after-quit-macos-acceptance.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { probeTerminalHost } from "../../packages/services/src/terminal/terminalHost/terminalHostClient.ts";
import { resolveTerminalHostDir } from "../../packages/services/src/terminal/terminalHost/terminalHostProtocol.ts";
import { launchDesktop, quitDesktop, waitFor, desktopAppPath } from "./desktop-acceptance-helpers.mjs";
import { alive, configureFixtureHome, createReceiptRecorder } from "./herd-status-macos-helpers.mjs";

assert.equal(process.platform, "darwin");
assert.ok(process.env.ORVLET_FIXTURE_OUTPUT, "Explicit receipt directory required");
const output = resolve(process.env.ORVLET_FIXTURE_OUTPUT);
await mkdir(output, { recursive: true });

let openGate;
const gate = new Promise((done) => (openGate = done));
const gated = { prompts: 0, answered: 0 };
const server = createServer((request, response) => {
  void (async () => {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    const base = { id: "fixture", created: 1, model: "fixture-model", object: "chat.completion.chunk" };
    if (!String(request.url).includes("/chat/completions")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", data: [{ id: "fixture-model", object: "model" }] }));
      return;
    }
    const offersTools = Array.isArray(body.tools) && body.tools.length > 0;
    let text = offersTools ? "Desktop reply." : "Handoff fixture";
    if (offersTools && JSON.stringify(body.messages ?? []).includes("AFTER_QUIT_MARKER")) {
      gated.prompts += 1;
      await gate;
      gated.answered += 1;
      text = "Reply finished while Orvlet was closed.";
    }
    if (!body.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`);
    response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    response.write(`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`);
    response.end("data: [DONE]\n\n");
  })();
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const port = server.address().port;

const report = {
  row: 367,
  sourceCommit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  checks: [],
  phase: "prepare",
  passed: false,
};
const fixture = await createAcpHome(port);
const hostDir = resolveTerminalHostDir(join(fixture.home, ".orvlet"), "/private/tmp");
const leaseDir = join(fixture.home, ".orvlet", "session-drivers");
const { persistReport, phase, check } = createReceiptRecorder(output, report, () => undefined);
let session;
let tuiPid;
const rendererErrors = [];

async function launch(name) {
  const next = await launchDesktop(fixture, name);
  next.page.on("pageerror", (error) => rendererErrors.push(error.message));
  return next;
}

async function readLease() {
  const names = await readdir(leaseDir).catch(() => []);
  const name = names.find((entry) => entry.endsWith(".json"));
  return name ? JSON.parse(await readFile(join(leaseDir, name), "utf8")) : null;
}

try {
  await phase("prepare");
  await configureFixtureHome(fixture, join(fixture.home, "no-fake-bin"));
  const settingsPath = join(fixture.home, ".orvlet", "v2", "setting.json");
  const settings = JSON.parse(await readFile(settingsPath, "utf8"));
  await writeFile(settingsPath, JSON.stringify({ ...settings, memoryEnabled: false, terminalKeepRunningAfterQuit: true }));
  await mkdir(join(fixture.home, ".orvlet", "cli"), { recursive: true });
  await writeFile(join(fixture.home, ".orvlet", "cli", "tui.json"), JSON.stringify({ version: 1, terminalTitle: [], notifications: { method: "bell", when: "unfocused" }, markdownGraphics: { mode: "off" } }));
  report.buildMeta = JSON.parse(await readFile(join(desktopAppPath, "out/metadata/build-meta.json"), "utf8"));

  await phase("desktop-turn");
  session = await launch("Orvlet handoff after quit 1");
  let { page } = session;
  await page.getByTestId("v4-composer-input").fill("Start in the desktop");
  await page.getByTestId("v4-composer-send").click();
  await page.getByText("Desktop reply.").first().waitFor({ timeout: 60_000 });
  const taskItem = page.locator('[data-testid^="task-item-"]').first();
  const taskId = (await taskItem.getAttribute("data-testid")).slice("task-item-".length);
  report.taskId = taskId;
  await check("a desktop turn ran in the task", { taskId });

  await phase("open-in-terminal");
  await page.getByTestId("workspace-more-button").click();
  await page.getByTestId("task-menu-open-in-terminal").click();
  await page.getByTestId("terminal-handoff-panel").waitFor({ timeout: 30_000 });
  await page.locator(".xterm-rows").getByText("Type a prompt").first().waitFor({ timeout: 60_000 });
  const claimed = await waitFor(async () => {
    const lease = await readLease();
    return lease?.claimedByPid && lease.ownerPid ? lease : false;
  }, "the TUI claimed and the Host bound the lease", 30_000);
  tuiPid = claimed.ownerPid;
  assert.equal(claimed.claimedByPid, claimed.ownerPid);
  await page.screenshot({ path: join(output, "handoff-active.png") });
  await page.locator(".xterm-helper-textarea").last().focus();
  await page.keyboard.type("Continue AFTER_QUIT_MARKER");
  await page.keyboard.press("Enter");
  await waitFor(() => gated.prompts > 0, "the TUI turn reached the model", 30_000);
  await check("Open in terminal started the Orvlet TUI in the terminal host and a TUI turn reached the model", { tuiPid });

  await phase("quit-while-turn-runs");
  await quitDesktop(session.app).catch(async () => session.app.close());
  session = undefined;
  assert.ok(alive(tuiPid), "the TUI survives the quit");
  openGate();
  await waitFor(() => gated.answered > 0, "the model answered after the quit");
  await new Promise((done) => setTimeout(done, 3_000));
  assert.ok(alive(tuiPid), "the TUI still drives the task with Orvlet closed");
  await check("Orvlet quit; the model answered the TUI turn while Orvlet was closed; the TUI kept running");

  await phase("relaunch-restore");
  session = await launch("Orvlet handoff after quit 2");
  page = session.page;
  await page.getByTestId(`task-item-${taskId}`).click();
  await page.getByTestId("terminal-handoff-panel").waitFor({ timeout: 30_000 });
  await page.screenshot({ path: join(output, "handoff-restored.png") });
  await check("after relaunch the task shows the restored handoff banner");

  await phase("take-back");
  await page.getByTestId("terminal-handoff-take-back").click();
  await page.getByTestId("terminal-handoff-panel").waitFor({ state: "detached", timeout: 30_000 });
  await waitFor(() => !alive(tuiPid), "the TUI ended");
  assert.equal(await readLease(), null, "the lease was released");
  await page.getByText("Reply finished while Orvlet was closed.").first().waitFor({ timeout: 30_000 });
  await page.screenshot({ path: join(output, "taken-back.png") });
  await check("Take back control ended the TUI, released the lease, and the desktop shows the answer that arrived while it was closed");

  report.rendererErrors = rendererErrors;
  report.passed = true;
  await phase("complete");
} catch (error) {
  report.error = String(error?.stack ?? error);
  await session?.page?.screenshot({ path: join(output, "failure.png") }).catch(() => undefined);
  await persistReport();
  throw error;
} finally {
  openGate();
  if (session) await session.app.close().catch(() => undefined);
  const client = await probeTerminalHost(hostDir).catch(() => null);
  if (client && !client.otherVersion) {
    await client.killAll().catch(() => undefined);
    client.close();
  }
  if (tuiPid && alive(tuiPid)) process.kill(tuiPid, "SIGKILL");
  server.closeAllConnections();
  await new Promise((done) => server.close(() => done()));
  await fixture.cleanup().catch(() => undefined);
  report.cleanup = { tuiStopped: tuiPid ? !alive(tuiPid) : true };
  report.rendererErrors = rendererErrors;
  await persistReport();
}
