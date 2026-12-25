// Run with: pnpm exec tsx --test tests/environment-browser-tabs-device.rows3028-3055.test.ts   (through lane.sh gpu)
// Rows 3028 + 3055 through the shipped wiring: RemoteControlController + createHostBrowserTabs (pinned Chrome,
// registry, tab bridge and device channel) over the real HTTPS listener, driven from the real phone page in a
// second Chrome (iPhone emulation). Nothing is mocked: pairing, tab open/control/type/watch/close, clipboard,
// file picker, download offers and popups all go through the page's own controls and the Mac's routes.
import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { createRequire } from "node:module";
import { createServer as createHttp } from "node:http";
import { request as httpsRequest } from "node:https";
import { createServer as createNet } from "node:net";
import { connect } from "node:tls";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RemoteControlController } from "../packages/desktop/src/main/remoteControl/remoteControlController.ts";
import { RemoteControlRelay } from "../packages/desktop/src/main/remoteControl/remoteControlRelay.ts";
import { RemoteControlStore } from "../packages/desktop/src/main/remoteControl/remoteControlStore.ts";
import { createHostBrowserTabs } from "../packages/desktop/src/main/browserTabs/hostBrowserTabs.ts";
import { createEnvironmentTabsBrowserBackend } from "../packages/desktop/src/main/browserTabs/environmentTabsBrowserBackend.ts";
import { pinnedChromeState } from "../packages/desktop/src/main/browserTabs/pinnedChrome.ts";

const require = createRequire(new URL("../packages/desktop/package.json", import.meta.url));
const { chromium, devices } = require("playwright-core");
const PHONE_CHROME = process.env.CHROME_EXECUTABLE ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const freePort = () => new Promise<number>((resolve) => { const s = createNet(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); }); });
const fakeEncryption = { encrypt: async (t: string) => `sealed:${Buffer.from(t).toString("base64")}`, decrypt: async (t: string) => Buffer.from(t.slice(7), "base64").toString() };
const call = (port: number, method: string, path: string, token?: string, body?: unknown) =>
  new Promise<{ status: number; json: any; bytes: Buffer }>((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = httpsRequest({ host: "127.0.0.1", port, method, path, rejectUnauthorized: false, headers: { host: `127.0.0.1:${port}`, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(payload ? { "content-type": "application/json", "content-length": String(payload.length) } : {}) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => { const bytes = Buffer.concat(chunks); let json: any = {}; try { json = JSON.parse(bytes.toString()); } catch {} resolve({ status: res.statusCode ?? 0, json, bytes }); });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
const spkiFor = (port: number) => new Promise<string>((resolve, reject) => {
  const socket = connect({ host: "127.0.0.1", port, servername: "localhost", rejectUnauthorized: false }, () => {
    const raw = socket.getPeerCertificate(false).raw;
    socket.end();
    resolve(createHash("sha256").update(new X509Certificate(raw).publicKey.export({ type: "spki", format: "der" })).digest("base64"));
  });
  socket.once("error", reject);
});
const waitFor = async (predicate: () => boolean | Promise<boolean>, label: string, ms = 30_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await predicate()) return; await new Promise((r) => setTimeout(r, 100)); }
  throw new Error(`timed out: ${label}`);
};

test("environment tabs and the remote tab bridge through the shipped phone page", { timeout: 900_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-tabs-device-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const site = createHttp((req, res) => {
    if (req.url === "/file.bin") { res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="report.bin"' }); res.end(Buffer.from("DOWNLOAD-BYTES-ON-HOST")); return; }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(req.url === "/popup" ? "<title>Popup</title>popup page" : `<title>Host page</title><input id=f autofocus style="width:300px;height:30px"><textarea id=t>copy me from the Mac</textarea><input type=file id=pick><pre id=r></pre>
<a id=d href="/file.bin" download>download</a><a id=p href="/popup" target=_blank>popup</a>
<script>document.getElementById("f").focus();pick.onchange=async()=>{r.textContent=pick.files[0].name+':'+await pick.files[0].text()}</script>`);
  });
  const sitePort = await new Promise<number>((resolve) => site.listen(0, "127.0.0.1", () => resolve((site.address() as { port: number }).port)));
  t.after(() => site.close());
  const siteUrl = `http://localhost:${sitePort}/`;

  const chromeDir = join(home, "browsers");
  const tabs = createHostBrowserTabs({ chrome: { dir: chromeDir }, quietMs: 120_000 });
  t.after(() => tabs.shutdown());
  const port = await freePort();
  const relay = new RemoteControlRelay({ now: Date.now, windowOrder: () => [1], sendWindowState: () => {}, sendAction: () => true, sendStart: () => true, sentMessages: () => [] } as never);
  const host = new RemoteControlController({
    store: new RemoteControlStore(join(home, "remote-control.json"), fakeEncryption as never), relay,
    listInterfaces: () => [{ kind: "lan", address: "127.0.0.1", interfaceName: "lo0" }], encryptionAvailable: async () => true,
    onStateChanged: () => {}, logger: { info: () => {}, warn: () => {} } as never, now: Date.now, hostInfo: () => ({ name: "Host Mac", version: "test" }),
    uploadsPath: join(home, "uploads"), browserTabs: tabs,
  });
  t.after(() => host.shutdown());
  await host.initialize();
  assert.equal((await host.configure({ enabled: true, address: "127.0.0.1", port })).running, true);
  const pairApi = async (name: string, scopes?: string[]) => {
    const started = await host.startPairing(scopes as never);
    const code = started.pairing!.code.replace(/[^A-Za-z0-9]/gu, "");
    const paired = await call(port, "POST", "/api/v1/pair", undefined, { code, deviceName: name });
    assert.equal(paired.status, 200, JSON.stringify(paired.json));
    return paired.json.token as string;
  };
  const tokenB = await pairApi("Laptop B");
  const tokenR = await pairApi("Watcher R", ["orchestration:read"]);

  // The phone pairs through its own page, like a person does.
  const started = await host.startPairing(undefined as never);
  const pairCode = started.pairing!.code;
  const phoneBrowser = await chromium.launch({ executablePath: PHONE_CHROME, headless: true, args: [`--ignore-certificate-errors-spki-list=${await spkiFor(port)}`] });
  t.after(() => phoneBrowser.close());
  const context = await phoneBrowser.newContext({ ...devices["iPhone 15"], acceptDownloads: true });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: `https://127.0.0.1:${port}` });
  const phone = await context.newPage();
  await phone.goto(`https://127.0.0.1:${port}/`);
  await phone.locator("#code").fill(pairCode.replace(/[^A-Za-z0-9]/gu, ""));
  await phone.getByRole("button", { name: "Pair", exact: true }).click();
  await phone.locator("#new-task").waitFor({ timeout: 30_000 });

  // Row 3028: the tab section is on the shipped phone page; the first tab downloads the pinned Chrome.
  assert.equal(await pinnedChromeState({ dir: chromeDir }), "missing");
  await phone.locator("#browser-tabs").waitFor({ timeout: 30_000 });
  assert.match(await phone.locator("#browser-tabs-empty").innerText(), /No browser tabs/);
  await phone.locator("#browser-tab-url").fill(siteUrl);
  await phone.locator("#browser-tab-open").click();
  await phone.locator("#browser-tab-list [data-tab-id]").first().waitFor({ timeout: 240_000 });
  assert.equal(await pinnedChromeState({ dir: chromeDir }), "ready", "the first tab downloaded the pinned Chrome once");
  const tabId = tabs.tabs.list()[0]!.id;
  await phone.locator("#browser-tab-watch").waitFor({ timeout: 30_000 });
  await waitFor(async () => (await phone.locator("#browser-tab-frame").evaluate((img: HTMLImageElement) => img.naturalWidth)) > 0, "frame image loads");

  // Typing without control is refused on the page (control for the success below).
  await phone.locator("#browser-tab-type").fill("nope");
  await phone.locator("#browser-tab-send").click();
  await phone.locator("#browser-tab-notice", { hasText: "Take control" }).waitFor({ timeout: 20_000 });
  assert.equal(await tabs.tabs.agentEvaluate(tabId, "document.getElementById('f').value"), "");

  // Take control on the page, then type: the host page receives the text.
  await phone.locator("#browser-tab-take").click();
  await phone.locator("#browser-tab-status", { hasText: "this device controls it" }).waitFor({ timeout: 20_000 });
  await phone.locator("#browser-tab-type").fill("hello from phone");
  await phone.locator("#browser-tab-send").click();
  await waitFor(async () => (await tabs.tabs.agentEvaluate(tabId, "document.getElementById('f').value")) === "hello from phone", "typed text reached the host page");

  // A second device is refused while the phone holds control; a read-only device lists and watches only.
  assert.equal((await call(port, "POST", `/api/v1/browser/tabs/${tabId}/control`, tokenB, { action: "take" })).status, 409);
  const listR = await call(port, "GET", "/api/v1/browser/tabs", tokenR);
  assert.deepEqual(listR.json.tabs.map((x: { id: string }) => x.id), [tabId]);
  const frameR = await call(port, "GET", `/api/v1/browser/tabs/${tabId}/frame`, tokenR);
  assert.deepEqual([...frameR.bytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  assert.equal((await call(port, "POST", `/api/v1/browser/tabs/${tabId}/control`, tokenR, { action: "take" })).status, 403);
  assert.equal((await call(port, "POST", "/api/v1/browser/tabs", tokenR, { url: siteUrl })).status, 403);

  // Row 3055: copy in the host tab reaches this phone's clipboard (it holds control).
  await phone.evaluate(() => navigator.clipboard.writeText("untouched"));
  await tabs.tabs.agentEvaluate(tabId, "(() => { const t = document.getElementById('t'); t.focus(); t.setSelectionRange(0, 7); document.execCommand('copy'); })()");
  await waitFor(async () => (await phone.evaluate(() => navigator.clipboard.readText())) === "copy me", "copy reached the phone clipboard");

  // The page's file picker opens the phone's picker; the phone's bytes reach the page.
  await tabs.tabs.agentEvaluate(tabId, "document.getElementById('pick').click()");
  await phone.locator("#browser-file").waitFor({ timeout: 20_000 });
  await phone.locator("#browser-file").setInputFiles({ name: "from-phone.txt", mimeType: "text/plain", buffer: Buffer.from("BYTES-FROM-PHONE") });
  await waitFor(async () => (await tabs.tabs.agentEvaluate(tabId, "document.getElementById('r').textContent")) === "from-phone.txt:BYTES-FROM-PHONE", "picker bytes reached the page");

  // A download is offered on the phone and stays on the Mac until saved; saving delivers the exact bytes.
  await tabs.tabs.agentEvaluate(tabId, "document.getElementById('d').click()");
  await phone.locator("#browser-save").waitFor({ timeout: 20_000 });
  const [saved] = await Promise.all([phone.waitForEvent("download"), phone.locator("#browser-save").click()]);
  const savedPath = await saved.path();
  assert.ok(savedPath);
  const { readFileSync } = await import("node:fs");
  assert.equal(readFileSync(savedPath, "utf8"), "DOWNLOAD-BYTES-ON-HOST");

  // A popup becomes its own tab, listed on the phone.
  await tabs.tabs.agentEvaluate(tabId, "document.getElementById('p').click()");
  await phone.locator('[data-browser-card="note"]', { hasText: "opened a new tab" }).waitFor({ timeout: 20_000 });
  await waitFor(async () => tabs.tabs.list().length === 2, "popup registered as its own tab");
  await phone.locator("#browser-tabs-refresh").click();
  await waitFor(async () => (await phone.locator("#browser-tab-list [data-tab-id]").count()) === 2, "phone lists both tabs");

  // An agent opens a tab with no device attached to it; every device lists it.
  const agentTab = await tabs.tabs.open(siteUrl, "agent");
  assert.ok("id" in agentTab);
  await phone.locator("#browser-tabs-refresh").click();
  await waitFor(async () => (await phone.locator("#browser-tab-list").innerText()).includes("Opened by an agent"), "agent tab listed on the phone");
  assert.equal(await tabs.tabs.agentEvaluate(agentTab.id, "document.title"), "Host page");

  // Release on the phone; the second device may now take control. Then it releases over the API.
  await phone.locator("#browser-tab-release").click();
  await waitFor(async () => tabs.tabs.controllerOf(tabId) === null, "phone released control");
  assert.equal((await call(port, "POST", `/api/v1/browser/tabs/${tabId}/control`, tokenB, { action: "take" })).status, 200);
  assert.equal((await call(port, "POST", `/api/v1/browser/tabs/${tabId}/control`, tokenB, { action: "release" })).status, 200);

  // An unsaved download offer is revoked when the phone closes the tab.
  await phone.locator("#browser-tabs-refresh").click();
  await phone.locator("#browser-tab-take").click();
  await waitFor(async () => tabs.tabs.controllerOf(tabId) !== null, "phone controls again");
  await tabs.tabs.agentEvaluate(tabId, "document.getElementById('d').click()");
  await phone.locator("#browser-save").waitFor({ timeout: 20_000 });
  await phone.locator("#browser-tab-close-tab").click();
  await waitFor(async () => (await phone.locator("#browser-save").count()) === 0, "offer revoked on tab close");
  await waitFor(async () => !tabs.tabs.list().some((tab) => tab.id === tabId), "tab closed on the Mac");

  // Row 3028 (the in-task leg): the running task's Browser tool drives this same registry through
  // the shipped backend — no new browser — and the tabs it opens are the ones every device lists.
  const backend = createEnvironmentTabsBrowserBackend(() => tabs.tabs);
  const discovery = backend.descriptors();
  assert.equal(discovery.length, 1);
  assert.equal(discovery[0]!.id, "env-tabs:main");
  assert.equal(backend.owns("env-tabs:main"), true);
  assert.equal(backend.owns("chrome:1234"), false);
  const run = (command: Record<string, unknown>) =>
    backend.execute({ browserId: "env-tabs:main", sessionId: "task-in-app", command: command as never });
  const listed = await run({ method: "list" });
  assert.equal(listed.ok, true);
  const openedTab = await run({ method: "newTab" });
  assert.equal(openedTab.ok, true);
  const envTabId = (openedTab as { tab: { tabId: string } }).tab.tabId;
  assert.ok(tabs.tabs.list().some((tab) => tab.id === envTabId), "the task's new tab is an environment tab");
  const moved = await run({ method: "navigate", url: siteUrl });
  assert.equal(moved.ok, true);
  assert.equal((moved as { tab: { url: string } }).tab.url, siteUrl, "navigate moved the task's tab");
  const evaluated = await run({ method: "evaluate", expression: "document.title" });
  assert.equal(evaluated.value, "Host page", "evaluate ran on the task's tab");
  const frame = await run({ method: "screenshot" });
  assert.deepEqual(
    [...Buffer.from((frame as { image: { base64: string } }).image.base64, "base64").subarray(0, 4)],
    [0x89, 0x50, 0x4e, 0x47],
    "the frame is a PNG",
  );
  const listTask = await call(port, "GET", "/api/v1/browser/tabs", tokenB);
  assert.ok(
    listTask.json.tabs.some((tab: { id: string }) => tab.id === envTabId),
    "a paired device lists the tab the task opened",
  );
  const unsupported = await run({ method: "snapshot" });
  assert.equal(unsupported.ok, false);
  assert.equal((unsupported as { error: { code: string } }).error.code, "capability_unsupported", "unsupported methods say so plainly");
  assert.equal((await run({ method: "closeSession" })).ok, true);
  assert.ok(tabs.tabs.list().some((tab) => tab.id === envTabId), "ending the task leaves the Mac's tab open");
  assert.equal((await run({ method: "close", tabId: envTabId })).ok, true);
  assert.ok(!tabs.tabs.list().some((tab) => tab.id === envTabId), "close removes the tab");

  await phone.screenshot({ path: join(home, "phone-browser-tabs.png") });
  console.log("rows 3028+3055 device proof passed");
});
