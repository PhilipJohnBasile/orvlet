// v828: proven no call home. Launches the desktop app on a disposable profile with NO provider configured (phase A:
// first run, every Settings section, an idle window longer than the 45 s automatic update check) and then with only a
// loopback scripted model (phase B: one chat turn). Every outbound connection is recorded two independent ways:
//   1. lsof -i on the app's whole process tree every 250 ms (sockets the OS holds, including the Node main process);
//   2. Chromium's own net log (--log-net-log): every URL request, host resolution and socket connect of the app.
// The verdict fails on any non-loopback endpoint or host, and on any forbidden vendor name anywhere in the capture.
// Run (source app):  node scripts/run-fixture-queue.mjs submit --fixture tests/fixtures/no-call-home-capture.row-v828.mjs --out <dir> --env ORVLET_FIXTURE_OUTPUT=<dir>
// Run (installed app): add --env ORVLET_PACKAGED_EXECUTABLE=/Applications/Orvlet.app/Contents/MacOS/Orvlet
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, quitDesktop } from "./desktop-acceptance-helpers.mjs";
import { packagedArgs, packagedPinFromEnv } from "./w35-packaged.mjs";

const exec = promisify(execFile);
const output = process.env.ORVLET_FIXTURE_OUTPUT;
assert.ok(output, "ORVLET_FIXTURE_OUTPUT is required");
await mkdir(output, { recursive: true });
const packagedExecutable = await packagedPinFromEnv();
const FORBIDDEN = /z\.ai|bigmodel|zhipu|chatglm|modelscope|aliyun|alibabacloud|dashscope|baidu|tencent|moonshot|deepseek\.com|\.cn\b/iu;
const LOOPBACK = /^(127\.|::1$|\[::1\]|localhost$|0\.0\.0\.0$|\*$|fe80:|::$)/iu;

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function descendants(rootPid) {
  const table = (await exec("ps", ["-axo", "pid=,ppid="])).stdout.trim().split("\n").map((line) => line.trim().split(/\s+/u).map(Number));
  const found = new Set([rootPid]);
  for (let grew = true; grew;) {
    grew = false;
    for (const [pid, ppid] of table) if (found.has(ppid) && !found.has(pid)) { found.add(pid); grew = true; }
  }
  return [...found];
}

function sampler(rootPid) {
  const seen = new Map();
  const raw = [];
  let stop = false;
  const loop = (async () => {
    while (!stop) {
      try {
        const pids = await descendants(rootPid);
        const out = await exec("lsof", ["-nP", "-i", "-a", "-p", pids.join(",")]).then((r) => r.stdout, (e) => e.stdout ?? "");
        for (const line of out.split("\n").slice(1)) {
          const cols = line.trim().split(/\s+/u);
          if (cols.length < 9) continue;
          const name = cols.slice(8).join(" ").replace(/\s*\(\w+\)\s*$/u, "");
          const proto = cols[7];
          const remote = name.includes("->") ? name.split("->")[1] : null;
          const key = `${cols[0]} ${proto} ${name}`;
          if (!seen.has(key)) { seen.set(key, { command: cols[0], pid: cols[1], proto, name, remote, firstSeen: new Date().toISOString() }); raw.push(line.trim()); }
        }
      } catch { /* the process may have exited between listing and lsof */ }
      await sleep(250);
    }
  })();
  return { seen, raw, async finish() { stop = true; await loop; } };
}

function nettopSampler(rootPid) {
  const seen = new Map();
  const raw = [];
  let stop = false;
  const loop = (async () => {
    while (!stop) {
      try {
        const pids = new Set(await descendants(rootPid));
        const out = await exec("nettop", ["-n", "-m", "tcp", "-l", "1"], { maxBuffer: 16 * 1024 * 1024 }).then((r) => r.stdout, (e) => e.stdout ?? "");
        let pid = null;
        for (const line of out.split("\n").slice(1)) {
          const text = line.trim();
          const process = new RegExp("^(\\d{2}:\\d{2}:\\d{2}\\.\\d+)(?!\\s*tcp[46]\\b)\\s+(.*)\\.(\\d+)\\s", "u").exec(text);
          if (process) { pid = Number(process[3]); continue; }
          const connection = new RegExp("^(\\d{2}:\\d{2}:\\d{2}\\.\\d+)\\s+(tcp4|tcp6)\\s+(\\S+?)<->(\\S+)", "u").exec(text);
          if (!connection || pid === null || !pids.has(pid)) continue;
          const remote = connection[4];
          if (remote === "*:*" || remote === "*.*" || remote.endsWith(".*")) continue;
          const key = `${pid} ${connection[2]} ${connection[3]}->${remote}`;
          if (!seen.has(key)) { seen.set(key, { pid, proto: connection[2], local: connection[3], remote, firstSeen: new Date().toISOString() }); raw.push(text); }
        }
      } catch { /* nettop may see a pid exit between the listing and the sample */ }
      await sleep(2000);
    }
  })();
  return { seen, raw, async finish() { stop = true; await loop; } };
}

const isLoopbackAddress = (remote) => {
  if (remote === null) return true; // a listener or unconnected UDP socket: nothing leaves the machine
  const host = remote.replace(/:\d+$/u, "");
  return LOOPBACK.test(host);
};

async function netlogHosts(path) {
  const text = await readFile(path, "utf8").catch(() => "");
  const hosts = new Set();
  const urls = new Set();
  let events = [];
  let types = {};
  try {
    const parsed = JSON.parse(text.trimEnd().endsWith("}") ? text : `${text.trimEnd().replace(/,$/u, "")}]}`);
    events = parsed.events ?? [];
    types = Object.fromEntries(Object.entries(parsed.constants?.logEventTypes ?? {}).map(([name, id]) => [id, name]));
  } catch { /* a truncated log still has the text scan below */ }
  // Only events that describe talking to a peer: requests, name resolution, sockets, connects. The Mac's own
  // interface addresses (NETWORK_*CONFIG_CHANGED) are not connections.
  const relevant = /URL_REQUEST|HOST_RESOLVER|SOCKET|CONNECT|DNS|PROXY|HTTP2_SESSION|QUIC/u;
  for (const event of events) {
    const name = types[event.type] ?? "";
    if (!relevant.test(name) || /CONFIG_CHANGED/u.test(name)) continue;
    for (const match of JSON.stringify(event.params ?? {}).matchAll(/"(?:host|url|address|source_address)":"([^"]+)"/gu)) {
      const value = match[1];
      if (/^https?:\/\//u.test(value)) { urls.add(value); hosts.add(new URL(value).hostname); }
      else hosts.add(value.replace(/:\d+$/u, "").replace(/^\[|\]$/gu, ""));
    }
  }
  return { hosts: [...hosts].sort(), urls: [...urls].sort(), bytes: text.length, text };
}

/** Finish or close the current first-run dialog before the settings tour or a chat. */
async function dismissOnboarding(page) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const welcome = page.getByTestId("welcome-continue");
    if (await welcome.count()) { await welcome.first().click().catch(() => {}); await sleep(800); continue; }
    const start = page.getByRole("button", { name: /^Start Orvlet/u });
    if (await start.count()) { await start.first().click().catch(() => {}); await sleep(800); continue; }
    const skip = page.getByTestId("first-model-skip");
    if (await skip.count()) { await skip.first().click().catch(() => {}); await sleep(800); continue; }
    const done = page.getByTestId("first-model-done");
    if (await done.count()) { await done.first().click().catch(() => {}); await sleep(800); continue; }
    break;
  }
  await page.keyboard.press("Escape").catch(() => {});
  await sleep(600);
}

async function phase(name, { withProvider, idleMs, chat, tour }) {
  const model = await startFakeModel([{ text: ["Local reply."] }]);
  const fixture = await createAcpHome(model.port, undefined, { modelProperties: { contextWindow: 200_000, promptProfile: "full" } });
  fixture.env.NODE_DEBUG = "net,http,https,tls,dns"; // the main process's own Node-level connects and lookups
  if (!withProvider) await rm(fixture.env.ORVLET_PERSONAL_PROVIDER_CONFIG_FILE, { force: true });
  const netlog = join(output, `${name}.netlog.json`);
  const netArg = `--log-net-log=${netlog}`;
  let app;
  let page;
  let samplerHandle;
  let nettopHandle;
  const record = { name, withProvider, steps: [], rendererErrors: [] };
  try {
    ({ app, page } = await launchDesktop(fixture, `No call home ${name}`, {
      backgroundAcceptance: true,
      ...(packagedExecutable ? { packagedExecutable, packagedArgs: [...packagedArgs, netArg], onApp: () => {} } : { extraArgs: [netArg] }),
    }));
    page.on("pageerror", (error) => record.rendererErrors.push(String(error)));
    let nodeDebug = "";
    app.process().stderr?.on("data", (chunk) => { nodeDebug += chunk; });
    app.process().stdout?.on("data", (chunk) => { nodeDebug += chunk; });
    record.nodeDebug = () => nodeDebug;
    samplerHandle = sampler(app.process().pid);
    nettopHandle = nettopSampler(app.process().pid);
    await sleep(3000);
    await page.screenshot({ path: join(output, `${name}-first-run.png`) });
    record.steps.push("first run screen shown");
    await dismissOnboarding(page);
    record.steps.push("first run: completed or dismissed");
    if (tour) {
      await page.getByTestId("task-settings-button").click();
      await sleep(1000);
      const ids = await page.locator('[data-testid^="settings-section-nav-"]').evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-testid")));
      for (const id of ids) {
        await page.getByTestId(id).click().catch(() => {});
        await sleep(400);
      }
      await page.screenshot({ path: join(output, `${name}-settings.png`) });
      record.steps.push(`opened ${ids.length} Settings sections`);
    }
    if (chat) {
      await page.getByTestId(`workspace-item-${fixture.workspace}`).click().catch(() => {});
      const composer = page.getByTestId("v4-composer-input");
      await composer.fill("hello");
      await composer.press("Escape");
      await page.getByTestId("v4-composer-send").click();
      await page.getByText("Local reply.", { exact: true }).waitFor({ timeout: 120_000 });
      await page.screenshot({ path: join(output, `${name}-chat.png`) });
      record.steps.push("local-model chat turn completed (loopback scripted model)");
    }
    await sleep(idleMs); // covers the 45 s automatic update check
    record.steps.push(`idle ${idleMs / 1000} s`);
  } finally {
    if (samplerHandle) await samplerHandle.finish();
    if (nettopHandle) await nettopHandle.finish();
    if (app) await quitDesktop(app).catch(() => {});
    model.close();
  }
  const nodeDebugText = record.nodeDebug?.() ?? "";
  await writeFile(join(output, `${name}.node-debug.txt`), nodeDebugText.slice(-200_000));
  const nodeConnects = [...new Set([...nodeDebugText.matchAll(/connect: find host ([^\s,]+)|createConnection ([^\s:]+):\d+|lookup(?:Service)?\(?["']?([A-Za-z0-9.-]+)/giu)].map((m) => (m[1] ?? m[2] ?? m[3]).toLowerCase()))];
  const nodeExternal = nodeConnects.filter((host) => !LOOPBACK.test(host) && !/\.(js|ts|mjs|cjs|json|node)$/u.test(host));
  const net = await netlogHosts(netlog);
  const connections = [...samplerHandle.seen.values()];
  const external = connections.filter((entry) => !isLoopbackAddress(entry.remote));
  const nettopConnections = [...(nettopHandle?.seen.values() ?? [])];
  const nettopExternal = nettopConnections.filter((entry) => {
    const host = entry.remote.replace(/:\d+$/u, "").replace(/\.\d+$/u, "").replace(/^\[|\]$/gu, "");
    return !LOOPBACK.test(host);
  });
  const externalHosts = net.hosts.filter((host) => host && !LOOPBACK.test(host));
  const forbidden = [...new Set([...net.text.matchAll(new RegExp(FORBIDDEN.source, "giu"))].map((m) => m[0].toLowerCase()))];
  const forbiddenInSockets = connections.filter((entry) => FORBIDDEN.test(entry.name));
  const netlogSize = await stat(netlog).then((info) => info.size).catch(() => 0);
  const { nodeDebug: _unused, ...recordData } = record;
  const summary = {
    ...recordData,
    lsofConnections: connections.length,
    externalSockets: external,
    nettopConnections: nettopConnections.length,
    nettopExternalSockets: nettopExternal,
    netlogBytes: netlogSize,
    netlogHosts: net.hosts,
    netlogExternalHosts: externalHosts,
    netlogUrls: net.urls.slice(0, 200),
    forbiddenInNetlog: forbidden,
    forbiddenInSockets,
    nodeDebugBytes: nodeDebugText.length,
    nodeConnectTargets: nodeConnects,
    nodeExternalTargets: nodeExternal,
    passed: nodeExternal.length === 0 && external.length === 0 && externalHosts.length === 0 && forbidden.length === 0 && forbiddenInSockets.length === 0 && netlogSize > 0 && nettopExternal.length === 0 && nettopConnections.length > 0,
  };
  await writeFile(join(output, `${name}.lsof.txt`), `${samplerHandle.raw.join("\n")}\n`);
  await writeFile(join(output, `${name}.nettop.txt`), `${nettopHandle?.raw.join("\n") ?? ""}\n`);
  if (netlogSize > 4_000_000) await rm(netlog, { force: true }); // keep the receipt small; the summary lists every host and URL
  return summary;
}

const report = { when: new Date().toISOString(), app: packagedExecutable ? `installed ${packagedExecutable.path} (sha256 ${packagedExecutable.sha256})` : "source Electron app", phases: [] };
try {
  report.phases.push(await phase("A-no-provider", { withProvider: false, idleMs: 75_000, chat: false, tour: true }));
  report.phases.push(await phase("B-local-chat", { withProvider: true, idleMs: 20_000, chat: true, tour: false }));
  report.passed = report.phases.every((p) => p.passed);
} catch (error) {
  report.error = String(error?.stack ?? error);
  report.passed = false;
} finally {
  await writeFile(join(output, "run.json"), JSON.stringify(report, null, 2));
  console.log("RECEIPT", join(output, "run.json"), JSON.stringify({ passed: report.passed, phases: report.phases.map((p) => ({ name: p.name, passed: p.passed, external: p.externalSockets.length, hosts: p.netlogExternalHosts })) }));
}
if (!report.passed) process.exitCode = 1;
