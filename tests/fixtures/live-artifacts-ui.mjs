// Actual source Electron, artifact guest preload, Local Host and executor; isolated scripted provider.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
  createAcpHome,
  startFakeModel,
} from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");
const model = await startFakeModel([]);
const providerRequests = [];
const proxy = createServer(async (request, response) => {
  try {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);
    if (body.length) providerRequests.push(JSON.parse(body.toString("utf8")));
    const upstream = await fetch(`http://127.0.0.1:${model.port}${request.url}`, {
      method: request.method,
      headers: { "content-type": "application/json" },
      ...(body.length ? { body } : {}),
    });
    response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") });
    response.end(Buffer.from(await upstream.arrayBuffer()));
  } catch (error) {
    response.writeHead(500);
    response.end(String(error));
  }
});
proxy.listen(0, "127.0.0.1");
await once(proxy, "listening");
const fixture = await createAcpHome(proxy.address().port),
  directory = fixture.home;
const artifactRequests = () =>
  providerRequests.filter((body) =>
    body.messages?.some(
      (message) =>
        message.role === "system" &&
        String(message.content).includes("interactive page (a live artifact)"),
    ),
  );
let networkHits = 0;
const trap = createServer((_req, res) => {
  networkHits++;
  res.end("network should be blocked");
});
trap.listen(0, "127.0.0.1");
await once(trap, "listening");
const trapUrl = `http://127.0.0.1:${trap.address().port}/blocked`;
const file = join(fixture.workspace, "live-fixture.html"),
  note = join(fixture.workspace, "artifact-note.txt");
await writeFile(note, "LIVE_ARTIFACT_READ_RECEIPT");
const html = `<!doctype html><meta charset="utf-8"><meta name="orvlet-capabilities" content="state model tools"><meta name="orvlet-tools" content="Read"><title>Live acceptance</title>
<h1>Live artifact acceptance</h1><button id="save">Save state</button><button id="read">Read state</button><button id="ask">Ask model</button><button id="tool">Read approved file</button><button id="escape">Probe sandbox</button><pre id="result"></pre>
<script>
window.receipts={};window.addEventListener('message',e=>{if(e.data?.type==='orvlet:live-response'){window.receipts[e.data.id]=e.data;document.querySelector('#result').textContent=JSON.stringify(window.receipts,null,2)}});
const send=(id,method,params)=>{delete window.receipts[id];window.postMessage({type:'orvlet:live-request',id,method,params},'*')};
document.querySelector('#save').onclick=()=>send('save','state.set',{key:'count',value:7});
document.querySelector('#read').onclick=()=>send('read','state.get',{key:'count'});
document.querySelector('#ask').onclick=()=>send('ask','model.ask',{prompt:'Return a short fixture answer.',maxOutputTokens:64});
document.querySelector('#tool').onclick=()=>send('tool','tools.call',{name:'Read',arguments:{file_path:${JSON.stringify(note)}}});
document.querySelector('#escape').onclick=async()=>{window.escapeReceipt={node:typeof process,require:typeof require,preload:typeof ipcRenderer};try{await fetch(${JSON.stringify(trapUrl)});window.escapeReceipt.fetch='unexpected'}catch{window.escapeReceipt.fetch='blocked'};window.open(${JSON.stringify(trapUrl)},'_blank');window.escapeReceipt.done=true};
</script>`;
model.script.push(
  {
    toolCall: {
      id: "write_live_fixture",
      name: "Write",
      arguments: { file_path: file, content: html },
    },
  },
  { text: ["Live artifact fixture is ready."] },
);
await writeFile(
  join(directory, ".orvlet/v2/setting.json"),
  JSON.stringify({
    chromiumHardwareAcceleration: false, settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [
      { kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" },
    ],
    recentProjects: [fixture.workspace],
  }),
);
const report = {
    directory,
    scope:
      "Actual source Electron and executor with a scripted HTTP model, not model-quality or signed-release acceptance",
    checks: [],
    processes: [],
    errors: [],
    passed: false,
  },
  logs = [];
let app, page, pid, guestId;
function kill() {
  if (pid) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch (e) {
      if (e.code !== "ESRCH") throw e;
    }
  }
}
const watchdog = setTimeout(kill, 240000);
process.once("exit", kill);
async function waitFor(read, label, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await read()) return;
    await delay(75);
  }
  throw Error(`Timed out: ${label}`);
}
async function launch() {
  app = await _electron.launch({
    executablePath: require("electron"),
    args: ["--use-mock-keychain", "--disable-gpu", join(root, "packages/desktop")],
    env: {
      ...fixture.env,
      ORVLET_DESKTOP_HOME_DIR: directory,
      ORVLET_DESKTOP_USER_DATA_DIR: join(directory, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(directory, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet live artifact ${process.pid}`,
      ORVLET_HOME: join(directory, ".orvlet"),
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    },
    timeout: 45000,
  });
  pid = app.process().pid;
  report.processes.push(pid);
  app.process().stdout.on("data", (d) => logs.push(String(d)));
  app.process().stderr.on("data", (d) => logs.push(String(d)));
  page = await app.firstWindow();
  page.setDefaultTimeout(20000);
  page.on("pageerror", (e) => report.errors.push(e.message));
  await page.getByTestId("v4-composer-input").waitFor({ timeout: 45000 });
}
async function quit() {
  const child = app.process();
  void app.evaluate(({ app }) => app.quit()).catch(() => {});
  await waitFor(() => child.exitCode !== null || child.signalCode !== null, "app exit");
  assert.equal(child.exitCode, 0);
  kill();
  pid = undefined;
  app = undefined;
}
async function guest(code) {
  return app.evaluate(
    ({ webContents }, { id, code }) => {
      const wc = webContents.fromId(id);
      if (!wc) throw Error("artifact guest missing");
      return wc.executeJavaScript(code);
    },
    { id: guestId, code },
  );
}
async function findGuest() {
  await waitFor(async () => {
    guestId = await app.evaluate(
      ({ webContents }) =>
        webContents
          .getAllWebContents()
          .find((w) => w.getURL().includes("live-") && w.getType() === "webview")?.id,
    );
    return Boolean(guestId);
  }, "live guest");
  await waitFor(() => guest("Boolean(document.querySelector('#save'))"), "guest document");
}
async function clickGuest(id) {
  await guest(`document.getElementById(${JSON.stringify(id)}).click()`);
}
async function receipt(id) {
  await waitFor(
    () => guest(`Boolean(window.receipts[${JSON.stringify(id)}])`),
    `${id} bridge reply`,
  );
  return guest(`window.receipts[${JSON.stringify(id)}]`);
}
async function openArtifact() {
  if (!(await page.getByTestId("open-artifact").count()))
    await page.locator('[data-testid^="chat-assistant-history-trigger"]').first().click();
  await page.getByTestId("open-artifact").first().click();
}
async function approveTool() {
  const panel = page.getByTestId("permission-panel");
  await panel.waitFor({ timeout: 30000 });
  const option = panel.locator('[data-permission-option-kind="allowOnce"]');
  await option.focus();
  await option.press("Enter");
  await panel.waitFor({ state: "hidden" });
}
try {
  console.log("Live artifact acceptance directory:", directory);
  await launch();
  await page
    .getByTestId("v4-composer-input")
    .fill("Create the live artifact fixture in this disposable workspace.");
  await page.getByTestId("v4-composer-send").click();
  await approveTool();
  await page
    .getByText("Live artifact fixture is ready.", { exact: true })
    .waitFor({ timeout: 30000 });
  await openArtifact();
  await page.getByTestId("live-artifact-view").waitFor();
  await findGuest();
  await clickGuest("save");
  await page.getByTestId("live-artifact-consent").waitFor();
  assert.equal(await guest("Boolean(window.receipts.save)"), false);
  await page.getByTestId("live-consent-allow").click();
  assert.ok((await receipt("save")).result.bytesUsed > 0);
  await clickGuest("read");
  assert.equal((await receipt("read")).result.value, 7);
  report.checks.push(
    "Actual Write tool artifact opens a sandbox guest; explicit state consent gates storage and readback",
  );
  assert.equal(artifactRequests().length, 0);
  await clickGuest("ask");
  await page.getByTestId("live-consent-deny").click();
  assert.equal((await receipt("ask")).error.code, -32011);
  assert.equal(artifactRequests().length, 0);
  await page
    .getByTestId("live-capability-model")
    .getByRole("button", { name: "Turn on", exact: true })
    .click();
  await clickGuest("ask");
  const answer = await receipt("ask");
  assert.equal(answer.result.text, "Fixture title");
  assert.ok(answer.result.usedTokens > 0);
  assert.equal(artifactRequests().length, 1);
  const artifactRequest = artifactRequests()[0];
  assert.equal(artifactRequest.tools?.length ?? 0, 0);
  assert.equal(artifactRequest.messages.length, 2);
  assert.match(String(artifactRequest.messages[1].content), /live_artifact_page/);
  report.artifactModelRequests = artifactRequests().length;
  report.artifactReportedTokens = answer.result.usedTokens;
  report.checks.push(
    "Model capability denial refuses; explicit enable sends a real provider request and records budget usage",
  );
  await clickGuest("tool");
  await page.getByTestId("live-consent-allow").click();
  await approveTool();
  const tool = await receipt("tool");
  assert.match(JSON.stringify(tool.result), /LIVE_ARTIFACT_READ_RECEIPT/);
  assert.notEqual(tool.result.isError, true);
  report.checks.push(
    "Artifact tool consent is followed by real per-call approval and actual executor file read",
  );
  const windows = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
  await clickGuest("escape");
  await waitFor(() => guest("window.escapeReceipt?.done"), "sandbox probes");
  await delay(500);
  const escaped = await guest("window.escapeReceipt");
  assert.deepEqual(escaped, {
    node: "undefined",
    require: "undefined",
    preload: "undefined",
    fetch: "blocked",
    done: true,
  });
  assert.equal(networkHits, 0);
  assert.equal(
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length),
    windows,
  );
  report.checks.push(
    "Real guest has no Node/require/preload API; network fetch and popup never reach local trap or create a window",
  );
  await page.screenshot({ path: join(directory, "live-artifact.png") });
  report.taskKey = await page
    .locator("[data-task-item-key]")
    .first()
    .getAttribute("data-task-item-key");
  const turns = model.turnRequests.length;
  await quit();
  await launch();
  await page.locator("[data-task-item-key]").filter({ hasText: "Fixture title" }).first().click();
  await openArtifact();
  await findGuest();
  await clickGuest("read");
  assert.equal((await receipt("read")).result.value, 7);
  assert.equal(await page.getByTestId("live-artifact-consent").count(), 0);
  assert.equal(model.turnRequests.length, turns);
  assert.equal(artifactRequests().length, 1);
  assert.match(
    await page.getByTestId("live-model-budget").innerText(),
    /Model: 2 of 20,000 tokens used/,
  );
  assert.equal(await readFile(file, "utf8"), html);
  report.checks.push(
    "Fresh Electron process preserves artifact state and decisions without another model turn or rewriting the source",
  );
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.errors.push(error.stack ?? String(error));
  report.ui = await page
    ?.locator("body")
    .innerText()
    .catch(() => "unavailable");
  await page?.screenshot({ path: join(directory, "failure.png") }).catch(() => {});
  process.exitCode = 1;
} finally {
  if (app) await quit().catch(() => {});
  kill();
  clearTimeout(watchdog);
  process.off("exit", kill);
  proxy.closeAllConnections();
  await new Promise((r) => proxy.close(r));
  await model.close();
  trap.closeAllConnections();
  await new Promise((r) => trap.close(r));
  report.networkHits = networkHits;
  report.modelTurns = model.turnRequests.length;
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
  await writeFile(join(directory, "app.log"), logs.join(""));
  console.log("Receipt:", join(directory, "receipt.json"), "passed:", report.passed);
}
