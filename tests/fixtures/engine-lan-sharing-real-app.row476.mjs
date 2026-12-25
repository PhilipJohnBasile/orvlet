// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Opt-in real-app acceptance for ledger row 476 (specs/orvlet-engine-lan-sharing.md, "Verification"):
// the desktop app from this checkout (Electron, isolated home and profile, mock keychain) with the
// release Orvlet Engine in packages/desktop/resources/orvlet-engine and a small MLX model cloned into
// the disposable home. Through the Settings page it loads the model, chooses the share address, turns
// Advertise with Bonjour off, turns **Share on the local network** on, presses **Copy key**, and then
// a VM peer on the same Mac (a Docker context whose daemon runs in a VM with its own address) runs the
// unchanged second-device helper against the URL the card shows. The card's device list must name the
// VM, never this Mac; **Stop sharing** must leave nothing listening.
//
//   ORVLET_ACCEPTANCE_MODEL_DIR=<MLX model folder, e.g. a Qwen3-0.6B-4bit snapshot> \
//   ORVLET_FIXTURE_OUTPUT=<dir> \
//   ORVLET_ENGINE_LAN_TEST_ADDRESS=<one private IPv4 address of this Mac> \
//   ORVLET_ENGINE_LAN_PEER_DOCKER_CONTEXT=<Docker context of the VM> \
//   [ORVLET_ENGINE_LAN_PEER_IMAGE=node:22-bookworm-slim] \
//     pnpm exec tsx tests/fixtures/engine-lan-sharing-real-app.row476.mjs
//
// Safety: the engine's port probe makes an outgoing connection to the chosen address, which macOS
// may count as local network access for the responsible app. Before sharing is turned on, the fixture
// checks that macOS holds the same app responsible for Electron, the engine and this fixture (the
// app that launched it), so no new identity can be asked; otherwise it stops. The key is never shown
// on screen, never written to disk or logs, and the renderer's clipboard write is captured in the page
// so the owner's system clipboard is never touched. Nothing is downloaded and no image is pulled.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { classifyPeerPath, parseProcNetRoute, VM_PEER_LABEL, VM_PEER_NOT_EVIDENCE_OF } from "./lan-peer-vm-path.ts";
import { closedPort, connectOutcome, createVmPeer, thisMacIPv4 } from "./lan-peer-vm-docker.ts";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../../", import.meta.url));
const desktopAppPath = join(root, "packages/desktop");
const require = createRequire(join(desktopAppPath, "package.json"));
const { _electron } = require("playwright-core");
const sourceModel = process.env.ORVLET_ACCEPTANCE_MODEL_DIR;
const output = process.env.ORVLET_FIXTURE_OUTPUT;
const lanAddress = process.env.ORVLET_ENGINE_LAN_TEST_ADDRESS?.trim();
const dockerContext = process.env.ORVLET_ENGINE_LAN_PEER_DOCKER_CONTEXT?.trim();
const peerImage = process.env.ORVLET_ENGINE_LAN_PEER_IMAGE?.trim() || "node:22-bookworm-slim";
assert.ok(sourceModel && output && lanAddress && dockerContext,
  "ORVLET_ACCEPTANCE_MODEL_DIR, ORVLET_FIXTURE_OUTPUT, ORVLET_ENGINE_LAN_TEST_ADDRESS and ORVLET_ENGINE_LAN_PEER_DOCKER_CONTEXT are required");
const MODEL_ID = "library/mlx/_root";
const engineBinary = join(desktopAppPath, "resources/orvlet-engine/orvlet-engine");
const peer = createVmPeer(dockerContext, peerImage);
const report = { peer: VM_PEER_LABEL, notEvidenceOf: VM_PEER_NOT_EVIDENCE_OF, output, lanAddress, phase: "prepared", checks: [], passed: false };
const secrets = new Set();
const clean = (text) => [...secrets].reduce((value, secret) => value.split(secret).join("<redacted key>"), String(text));
let app;
let page;
let model;
let fixture;
let addedRoute;
let electronPid;

async function phase(name) {
  report.phase = name;
  await writeFile(join(output, "run.json"), `${clean(JSON.stringify(report, null, 2))}\n`);
}

async function waitFor(read, label, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await delay(250);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const card = () => page.getByTestId("engine-lan-sharing").first();
const cardText = () => card().innerText().catch(() => "");

/** The pid macOS holds responsible for `pid` (TCC and Local Network attribution). */
async function responsiblePid(pid) {
  const program =
    "import ctypes,sys\nf=ctypes.CDLL(None).responsibility_get_pid_responsible_for_pid\nf.restype=ctypes.c_int\nf.argtypes=[ctypes.c_int]\nprint(f(int(sys.argv[1])))";
  const { stdout } = await run("/usr/bin/python3", ["-I", "-c", program, String(pid)]);
  return Number(stdout.trim());
}

async function processPath(pid) {
  const { stdout } = await run("/bin/ps", ["-o", "comm=", "-p", String(pid)]).catch(() => ({ stdout: "" }));
  return stdout.trim();
}

/** Descendants of `pid` whose executable name ends with `name`. */
async function descendants(pid, name) {
  const { stdout } = await run("/bin/ps", ["-A", "-o", "pid=,ppid=,comm="]);
  const rows = stdout.split("\n").map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/u)).filter(Boolean)
    .map((match) => ({ pid: Number(match[1]), ppid: Number(match[2]), comm: match[3] }));
  const tree = new Set([pid]);
  for (let grew = true; grew;) {
    grew = false;
    for (const row of rows) if (tree.has(row.ppid) && !tree.has(row.pid)) { tree.add(row.pid); grew = true; }
  }
  return rows.filter((row) => tree.has(row.pid) && row.comm.endsWith(name));
}

async function prepareHome() {
  model = await startFakeModel([]);
  fixture = await createAcpHome(model.port);
  const libraryModel = join(fixture.home, "models", "lan-model");
  await mkdir(join(fixture.home, "models"), { recursive: true });
  // APFS clone of a model already on disk (symlinks dereferenced); the source is not touched.
  await run("/bin/cp", ["-cRL", sourceModel, libraryModel]);
  await mkdir(join(fixture.home, ".orvlet/v2"), { recursive: true });
  await writeFile(join(fixture.home, ".orvlet/v2/setting.json"), JSON.stringify({
    chromiumHardwareAcceleration: false,
    computerUseEnabled: false,
    browserUseChromeEnabled: false,
    companionPetEnabled: false,
    settingsSyncFirstRunPromptHandled: true,
    keepEngineRunning: false,
    orvletModelsDirectory: join(fixture.home, "managed"),
    orvletModelLibraryFolders: [{ id: "mlx", path: libraryModel }],
    lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
    recentProjects: [fixture.workspace],
  }));
}

async function preparePeerPath() {
  const mac = thisMacIPv4();
  const network = await peer.peerNetwork();
  report.peerAddresses = network.interfaces.map((entry) => entry.address);
  assert.ok(report.peerAddresses.length > 0 && report.peerAddresses.every((address) => !mac.has(address)), "the VM has its own addresses");
  let path = classifyPeerPath({ routes: parseProcNetRoute(network.routeTable), peerAddresses: network.interfaces, shareAddress: lanAddress, macAddresses: mac });
  report.pathBefore = path;
  if (path.kind === "needs-route") {
    addedRoute = path.add;
    await peer.vmRoute("replace", addedRoute);
    const rerouted = await peer.peerNetwork();
    path = classifyPeerPath({ routes: parseProcNetRoute(rerouted.routeTable), peerAddresses: rerouted.interfaces, shareAddress: lanAddress, macAddresses: mac });
  }
  report.path = path;
  report.addedRoute = addedRoute ?? null;
  assert.ok(path.kind === "direct" || path.kind === "routed", `the VM reaches ${lanAddress} without a relay: ${JSON.stringify(path)}`);
  return mac;
}

async function launch() {
  app = await _electron.launch({
    executablePath: require("electron"),
    args: ["--use-mock-keychain", "--disable-gpu", desktopAppPath],
    cwd: desktopAppPath,
    env: {
      ...fixture.env,
      ORVLET_DESKTOP_HOME_DIR: fixture.home,
      ORVLET_DESKTOP_USER_DATA_DIR: join(fixture.home, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(fixture.home, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet LAN sharing acceptance ${process.pid}`,
      ORVLET_HOME: join(fixture.home, ".orvlet"),
      ORVLET_LOCAL_RUNTIME_DETECTION: "off",
      ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    },
    timeout: 180_000,
  });
  electronPid = app.process().pid;
  report.appLog = [];
  app.process().stdout?.on("data", (chunk) => report.appLog.push(String(chunk).slice(0, 2_000)));
  app.process().stderr?.on("data", (chunk) => report.appLog.push(String(chunk).slice(0, 2_000)));
  page = await waitFor(async () => {
    for (const candidate of app.windows()) {
      if (await candidate.getByTestId("v4-composer-input").count().catch(() => 0)) return candidate;
    }
    return false;
  }, "main window", 180_000);
  page.setDefaultTimeout(30_000);
}

async function runAcceptance(mac) {
  await phase("load-model");
  await page.getByTestId("task-settings-button").click();
  await page.getByRole("button", { name: "Model library", exact: true }).click();
  await page.getByTestId("model-library-tab-library").click();
  const load = page.getByTestId("model-library-load").first();
  await load.waitFor({ timeout: 60_000 });
  await load.click();
  await page.getByTestId("model-library-unload").first().waitFor({ timeout: 180_000 });
  await page.getByTestId("model-library-tab-engine").click();
  await card().waitFor({ timeout: 30_000 });
  await card().scrollIntoViewIfNeeded();
  report.checks.push("Settings → Model library loaded the cloned MLX model and the Engine tab shows the LAN sharing card");

  await phase("responsibility");
  const engines = await descendants(electronPid, "orvlet-engine");
  assert.equal(engines.length, 1, `one engine runs under Electron: ${JSON.stringify(engines)}`);
  const own = await responsiblePid(process.pid);
  const responsible = { fixture: own, electron: await responsiblePid(electronPid), engine: await responsiblePid(engines[0].pid) };
  report.responsible = { ...responsible, app: await processPath(own), engineExecutable: engines[0].comm };
  assert.ok(responsible.electron === own && responsible.engine === own,
    `macOS attributes Electron and the engine to the app that launched this fixture; stopping before any LAN access: ${JSON.stringify(report.responsible)}`);
  report.checks.push("Before sharing: macOS holds the launching app responsible for Electron and the engine (no new Local Network identity)");

  await phase("configure");
  assert.match(await cardText(), /Off\. Nothing listens on the network\./u);
  await page.getByTestId("engine-lan-sharing-address").click();
  await page.getByRole("option").filter({ hasText: `: ${lanAddress} (` }).first().click();
  const preferred = 47_832 + Math.floor(Math.random() * 400) * 10;
  await page.getByTestId("engine-lan-sharing-port").fill(String(preferred));
  const advertise = page.getByTestId("engine-lan-sharing-advertise");
  if ((await advertise.getAttribute("data-state")) === "checked") await advertise.click();
  assert.equal(await advertise.getAttribute("data-state"), "unchecked", "Advertise with Bonjour is off");
  assert.equal(await page.getByTestId("engine-lan-sharing-https").getAttribute("data-state"), "unchecked", "HTTP share");
  await card().screenshot({ path: join(output, "card-off.png") });

  await phase("share");
  await page.getByTestId("engine-lan-sharing-switch").click();
  const description = await waitFor(async () => {
    const text = await cardText();
    return /Devices use http:\/\/[\d.]+:\d+\/v1 with the LAN key\./u.test(text) ? text : false;
  }, "sharing on", 30_000);
  const baseUrl = description.match(/Devices use (http:\/\/[\d.]+:\d+\/v1) with the LAN key\./u)[1];
  assert.ok(baseUrl.startsWith(`http://${lanAddress}:`), baseUrl);
  report.baseUrl = baseUrl;
  report.preferredPort = preferred;
  assert.equal(await page.getByTestId("engine-lan-sharing-switch").getAttribute("data-state"), "checked");
  assert.doesNotMatch(await cardText(), /Advertised with Bonjour/u, "nothing advertised");
  report.checks.push(`The Share on the local network switch started an HTTP share; the card shows ${baseUrl}`);

  await phase("copy-key");
  await page.evaluate(() => {
    // Capture the renderer's clipboard write in the page; the system clipboard stays untouched.
    window.__orvletCopied = [];
    navigator.clipboard.writeText = async (text) => { window.__orvletCopied.push(text); };
  });
  await page.getByTestId("engine-lan-sharing-copy-key").click();
  const key = await waitFor(() => page.evaluate(() => window.__orvletCopied[0] ?? ""), "Copy key", 15_000);
  secrets.add(key);
  assert.match(key, /^orvlet-lan-[0-9a-f]{64}$/u, "Copy key copied a LAN key");
  assert.ok(!(await page.locator("body").innerText()).includes(key), "the key is never shown on screen");
  report.checks.push("Copy key put the LAN key on the (captured) clipboard; it never appears on screen");

  await phase("peer-helper");
  const helper = await peer.runHelper({ baseUrl, key, model: MODEL_ID });
  report.helper = { exitCode: helper.exitCode, answers: helper.answered, transcript: helper.transcript.slice(0, 6_000) };
  assert.doesNotMatch(helper.transcript, /orvlet-lan-[0-9a-f]{64}/u, "the key never appears in the helper's output");
  assert.equal(helper.exitCode, 0, `the helper passed:\n${helper.transcript}`);
  assert.match(helper.transcript, /Peer acceptance passed for /u);
  report.refusals = await peer.inPeer(peer.PEER_REFUSALS, [`${baseUrl}/`, ""], key);
  assert.deepEqual([report.refusals.noKey, report.refusals.wrongKey, report.refusals.origin, report.refusals.health, report.refusals.unloaded], [401, 401, 403, 403, 404], JSON.stringify(report.refusals));
  report.checks.push("From the VM the unchanged helper passed with the copied key; no key/wrong key 401, Origin 403, /health 403, unloaded model 404");

  await phase("client-list");
  const clients = await waitFor(async () => {
    const items = await page.getByTestId("engine-lan-sharing-client").allInnerTexts().catch(() => []);
    return items.some((item) => report.peerAddresses.some((address) => item.startsWith(`${address} `))) ? items : false;
  }, "the VM in the device list", 30_000);
  report.clients = clients;
  assert.ok(clients.every((item) => ![...mac].some((address) => item.startsWith(`${address} `))), `no listed device is this Mac: ${clients}`);
  await card().screenshot({ path: join(output, "card-sharing.png") });
  report.checks.push(`The card's device list names the VM (${clients.join("; ")}) and not this Mac`);

  await phase("stop");
  const port = Number(new URL(baseUrl).port);
  await page.getByTestId("engine-lan-sharing-stop").click();
  await waitFor(async () => /Off\. Nothing listens on the network\./u.test(await cardText()), "sharing off", 30_000);
  await card().screenshot({ path: join(output, "card-stopped.png") });
  const local = await connectOutcome(lanAddress, port);
  assert.equal(local, "ECONNREFUSED", `after Stop sharing nothing listens on ${lanAddress}:${port}`);
  const after = await peer.inPeer(peer.PEER_REFUSED, [lanAddress, String(port)]);
  report.afterStop = { fromThisMac: local, fromVm: after };
  if (after.refused !== true) {
    assert.equal(after.outcome, "timeout", JSON.stringify(after));
    const controlPort = await closedPort(lanAddress, port);
    const control = await peer.inPeer(peer.PEER_REFUSED, [lanAddress, String(controlPort)]);
    assert.deepEqual(control, after, `a closed control port answers the VM the same way: ${JSON.stringify(control)}`);
    report.afterStop.control = { port: controlPort, ...control };
  }
  report.checks.push("Stop sharing: this Mac refuses the port; the VM cannot connect");
  report.passed = true;
  await phase("passed");
}

/** Kills Electron's whole process group (Playwright starts it as a group leader), then the pid itself. */
function killElectron() {
  if (!electronPid) return;
  for (const target of [-electronPid, electronPid]) {
    try { process.kill(target, "SIGKILL"); } catch {}
  }
}
const watchdog = setTimeout(() => {
  killElectron();
  process.exit(2);
}, 600_000);
try {
  await mkdir(output, { recursive: true });
  report.engine = { path: engineBinary, sha256: (await run("/usr/bin/shasum", ["-a", "256", engineBinary])).stdout.split(" ")[0] };
  report.buildMeta = JSON.parse(await readFile(join(desktopAppPath, "out/metadata/build-meta.json"), "utf8"));
  await prepareHome();
  const mac = await preparePeerPath();
  await phase("launch");
  await launch();
  await runAcceptance(mac);
} catch (error) {
  report.failure = clean(error instanceof Error ? `${error.message}\n${error.stack}` : String(error));
  if (page) {
    report.ui = clean(await page.locator("body").innerText().catch(() => "unavailable")).slice(-4_000);
    await page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
  }
  await phase("failed");
  console.error(report.failure);
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  if (app) {
    await app.close().catch(() => {});
    killElectron();
  }
  if (addedRoute) await peer.vmRoute("del", addedRoute).catch((error) => console.error(`removing the VM route failed: ${error.message}`));
  await model?.close();
  await fixture?.cleanup();
  if (report.appLog) report.appLog = report.appLog.slice(-60).map(clean);
  await writeFile(join(output, "run.json"), `${clean(JSON.stringify(report, null, 2))}\n`);
  console.log("LAN sharing real-app receipt:", join(output, "run.json"), "passed:", report.passed);
}
