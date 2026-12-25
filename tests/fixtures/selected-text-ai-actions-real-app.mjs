// Row 1409 real-app acceptance (specs/selected-text-ai-actions-v153-row-1409.md): the built desktop app
// in background acceptance mode on a disposable home, a scripted local model on 127.0.0.1, and the exact
// generated Services shell script (the one an installed workflow runs) sent to the live app's private
// socket. Run with: ORVLET_FIXTURE_OUTPUT=<dir> pnpm exec tsx tests/fixtures/selected-text-ai-actions-real-app.mjs
// It never installs a Service in ~/Library/Services and never launches another app: `/usr/bin/open` is
// replaced by a recorder. The other-app Services invocation itself is an owner acceptance step.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { shellQuote } from "../../packages/desktop/src/main/desktopSendToOrvletServices.ts";
import { selectedTextAiSocketPath } from "../../packages/desktop/src/main/selectedTextAiMain.ts";
import { buildSelectedTextAiServiceScript } from "../../packages/desktop/src/main/selectedTextAiServices.ts";
import { launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

const output = process.env.ORVLET_FIXTURE_OUTPUT;
assert.ok(output, "ORVLET_FIXTURE_OUTPUT is required");
await mkdir(output, { recursive: true });
const checks = [];
const check = (name, ok, detail = "") => {
  checks.push(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  assert.ok(ok, `${name} ${detail}`);
};

// ── Scripted local model: records every request; a selection containing STALL never finishes. ──
const modelRequests = [];
const REWRITE = "Rewritten by the fixture model ✓\nSecond line kept.";
const server = createServer((request, response) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    const record = { path: request.url, body, closedEarly: false };
    modelRequests.push(record);
    const text = JSON.stringify(body.messages ?? body.input ?? "");
    const base = { id: "fixture", created: 1, model: "fixture-model" };
    if (text.includes("STALL")) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "Working" }, finish_reason: null }] })}\n\n`);
      request.socket.once("close", () => (record.closedEarly = true));
      return;
    }
    if (!body.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: REWRITE }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta, finish = null) =>
      response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    send({ role: "assistant", content: REWRITE });
    send({}, "stop");
    response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const modelPort = server.address().port;

const fixture = await createAcpHome(modelPort);
const action = { id: randomUUID(), name: "Rewrite clearly", prompt: "Rewrite the selected text clearly." };
await writeFile(
  join(fixture.home, ".orvlet/v2/setting.json"),
  JSON.stringify({
    chromiumHardwareAcceleration: false,
    settingsSyncFirstRunPromptHandled: true,
    sendToOrvletServices: true,
    selectedTextAiActions: [action],
    lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
    recentProjects: [fixture.workspace],
  }),
);

const logs = [];
let app;
let pid;
const scriptDir = join(output, "service");
await mkdir(scriptDir, { recursive: true });
const openRecord = join(scriptDir, "open-calls.txt");
const kill = () => {
  if (!pid) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
};
const watchdog = setTimeout(() => {
  kill();
  process.exit(3);
}, 300_000);
process.once("exit", kill);

// As Automator's Run Shell Script runs it: no arguments, the selection and one newline on stdin.
// The one output line is what the workflow's Run AppleScript action receives: a base64 result,
// nothing (end silently, selection unchanged), or the refused or unavailable marker (an English error).
function runService(scriptPath, selection) {
  return new Promise((resolve) => {
    const child = spawn("/bin/zsh", [scriptPath], { stdio: ["pipe", "pipe", "ignore"], timeout: 60_000 });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.on("error", () => resolve({ code: -1, stdout }));
    child.on("close", (code) => resolve({ code: code ?? -1, stdout }));
    child.stdin.end(`${selection}\n`, "utf8");
  });
}
const decoded = (stdout) => Buffer.from(stdout, "base64").toString("utf8");
const requestsWith = (marker) => modelRequests.filter((request) => JSON.stringify(request.body).includes(marker));

try {
  const launched = await launchDesktop(fixture, "Orvlet selected-text acceptance", {
    backgroundAcceptance: true,
    onApp: (electronApp) => {
      pid = electronApp.process().pid;
      electronApp.process().stdout.on("data", (data) => logs.push(String(data)));
      electronApp.process().stderr.on("data", (data) => logs.push(String(data)));
    },
  });
  app = launched.app;
  const page = launched.page;
  page.on("console", (message) => logs.push(`renderer:${message.type()}: ${message.text()}\n`));

  const [tempDir, userDataDir, visible] = await app.evaluate(({ app: electronApp, BrowserWindow }) => [
    electronApp.getPath("temp"),
    electronApp.getPath("userData"),
    BrowserWindow.getAllWindows().some((window) => window.isVisible()),
  ]);
  check("background acceptance keeps every window hidden", visible === false);
  const socketPath = selectedTextAiSocketPath(tempDir, userDataDir, process.getuid());
  await waitFor(() => existsSync(socketPath), "the selected-text socket", 30_000);
  const socketMode = (await stat(socketPath)).mode & 0o777;
  const directoryMode = (await stat(join(socketPath, ".."))).mode & 0o777;
  check("the private socket is owner-only", socketMode === 0o600 && directoryMode === 0o700, `socket ${socketMode.toString(8)}, directory ${directoryMode.toString(8)}`);

  const recorder = join(scriptDir, "open");
  await writeFile(recorder, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> ${shellQuote(openRecord)}; done\n`);
  await chmod(recorder, 0o755);
  const scriptPath = join(scriptDir, "service.zsh");
  await writeFile(
    scriptPath,
    buildSelectedTextAiServiceScript({ appBundlePath: "/Applications/Orvlet Acceptance Missing.app", socketPath, actionId: action.id })
      .replaceAll("/usr/bin/open", recorder),
  );

  const dialog = page.getByTestId("selected-text-ai-action-dialog");
  const waitForPhase = (phase) => page.locator(`[data-testid="selected-text-ai-action-dialog"][data-phase="${phase}"]`).waitFor({ timeout: 45_000 });

  // 1. Review, then Replace selection: the Service prints exactly the reviewed result.
  const first = "Selected in another app MARK-ONE ✓\nwith a second line";
  const replaced = runService(scriptPath, first);
  await waitForPhase("review");
  const shownSelection = await page.getByTestId("selected-text-ai-action-selection").textContent();
  const shownResult = await page.getByTestId("selected-text-ai-action-result").textContent();
  check("the review shows the selection and the model result", shownSelection === first && shownResult === REWRITE);
  await page.getByTestId("selected-text-ai-action-replace").click();
  const replacedResult = await replaced;
  check("Replace selection returns exactly the reviewed text to the Service", replacedResult.code === 0 && decoded(replacedResult.stdout) === REWRITE, JSON.stringify(replacedResult));
  const firstRequests = requestsWith("MARK-ONE");
  check("the selection reached exactly one model request", firstRequests.length === 1);
  const firstBody = firstRequests[0].body;
  check("that request offered no tools", !Array.isArray(firstBody.tools) || firstBody.tools.length === 0);
  check("the saved prompt and the selection were sent once", JSON.stringify(firstBody).split("MARK-ONE").length === 2 && JSON.stringify(firstBody).includes(action.prompt));
  await dialog.waitFor({ state: "detached", timeout: 15_000 });

  // 2. Don't replace: nothing is printed, so the Service ends silently and the selection stays.
  const declined = runService(scriptPath, "Keep this MARK-TWO");
  await waitForPhase("review");
  await page.getByTestId("selected-text-ai-action-decline").click();
  const declinedResult = await declined;
  check("Don't replace returns nothing", declinedResult.code === 0 && declinedResult.stdout === "", JSON.stringify(declinedResult));
  await dialog.waitFor({ state: "detached", timeout: 15_000 });

  // 3. Cancel while the model is still working: the model request is cancelled, nothing returned.
  const cancelled = runService(scriptPath, "STALL MARK-THREE");
  await waitForPhase("generating");
  await waitFor(() => requestsWith("MARK-THREE").length === 1, "the stalled model request");
  await page.getByTestId("selected-text-ai-action-cancel").click();
  const cancelledResult = await cancelled;
  check("Cancel during generation returns nothing", cancelledResult.code === 0 && cancelledResult.stdout === "", JSON.stringify(cancelledResult));
  await waitFor(() => requestsWith("MARK-THREE")[0].closedEarly, "the cancelled model request to close", 20_000);
  check("Cancel stopped the model request", requestsWith("MARK-THREE")[0].closedEarly === true);
  await dialog.waitFor({ state: "detached", timeout: 15_000 });

  // 4. An empty selection never reaches Orvlet.
  const empty = await runService(scriptPath, "");
  check("an empty selection is refused before Orvlet", empty.code === 0 && empty.stdout === "");

  // 5. With the feature off, Main refuses the request before any window or model sees it.
  await page.evaluate(() => window.orvlet.syncAppSettings({ sendToOrvletServices: false }));
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  const before = modelRequests.length;
  const off = await runService(scriptPath, "Feature off MARK-FIVE");
  check("a disabled feature is refused with the Service's English error and starts no model request", off.code === 0 && off.stdout === "ORVLET_REFUSED" && modelRequests.length === before, JSON.stringify(off));
  check("no dialog opened for the disabled request", (await dialog.count()) === 0);

  const openCalls = existsSync(openRecord) ? (await readFile(openRecord, "utf8")).trim() : "";
  check("a running Orvlet was never launched again", openCalls === "");

  // Privacy: neither the selections nor the result appear in any log Orvlet wrote. The owning Host's
  // runtime events and model I/O records are the disclosed persistence (spec, "Data and privacy
  // boundary"); they are listed for the receipt, not counted as logs.
  const files = [];
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) files.push(path);
    }
  };
  await walk(fixture.home);
  const markers = /MARK-ONE|MARK-TWO|MARK-THREE|Rewritten by the fixture model/u;
  const matching = [];
  for (const path of files) {
    const text = await readFile(path, "latin1").catch(() => "");
    if (markers.test(Buffer.from(text, "latin1").toString("utf8"))) matching.push(path.slice(fixture.home.length + 1));
  }
  const logMatches = matching.filter((path) => /\.log$|(^|\/)logs?\//u.test(path));
  checks.push(`INFO files holding a selection or result: ${matching.join(", ") || "none"}`);
  check("selections and results are not logged", !markers.test(logs.join("")) && logMatches.length === 0, logMatches.join(", "));
  const logText = logs.join("") + (await Promise.all(files.filter((path) => path.endsWith('.log')).map((path) => readFile(path, "utf8").catch(() => "")))).join("\n");
  const agentLine = logText.split("\n").find((line) => /orvlet\.cjs/u.test(line));
  checks.push(`INFO agent bundle line: ${agentLine ? agentLine.slice(0, 400) : "not found in logs"}`);
  check("app quits cleanly", (await quitDesktop(app)) === 0);
  app = undefined;
} catch (error) {
  checks.push(`ERROR ${error instanceof Error ? error.stack : String(error)}`);
  throw error;
} finally {
  clearTimeout(watchdog);
  await writeFile(join(output, "checks.log"), `${checks.join("\n")}\n`);
  await writeFile(join(output, "app.log"), logs.join(""));
  if (app) await quitDesktop(app).catch(kill);
  server.closeAllConnections();
  server.close();
  await fixture.cleanup();
}
console.log(checks.join("\n"));
