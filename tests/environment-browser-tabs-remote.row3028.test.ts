// Run with: pnpm exec tsx --test tests/environment-browser-tabs-remote.row3028.test.ts   (through lane.sh gpu)
// Row 3028 over the real remote-control HTTPS listener: the first tab downloads the pinned headless Chrome from
// Google's Chrome for Testing storage once (SHA-256 checked), tabs are listed identically for every paired device,
// `localhost` resolves on the host, a device must take control before typing, a read-only device only watches, and a
// device that goes quiet frees its lease. Nothing here is mocked: real Chrome, real TLS listener, real downloads.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer as createHttp } from "node:http";
import { request as httpsRequest } from "node:https";
import { createServer as createNet } from "node:net";
import { mkdtemp, readFile, stat, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RemoteControlController } from "../packages/desktop/src/main/remoteControl/remoteControlController.ts";
import { RemoteControlRelay } from "../packages/desktop/src/main/remoteControl/remoteControlRelay.ts";
import { RemoteControlStore } from "../packages/desktop/src/main/remoteControl/remoteControlStore.ts";
import { createHostBrowserTabs } from "../packages/desktop/src/main/browserTabs/hostBrowserTabs.ts";
import { ensurePinnedChrome, pinnedChromeBuild, pinnedChromeState, PINNED_CHROME_VERSION } from "../packages/desktop/src/main/browserTabs/pinnedChrome.ts";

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

test("environment browser tabs over the remote-control listener with a real pinned Chrome", { timeout: 900_000 }, async (t) => {
  assert.ok(pinnedChromeBuild(), "this platform has a pinned Chrome build");
  const home = await mkdtemp(join(tmpdir(), "orvlet-tabs-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const requests: string[] = [];
  const page = createHttp((req, res) => {
    requests.push(req.headers.host ?? "");
    res.writeHead(200, { "content-type": "text/html" });
    res.end(req.url === "/two" ? "<title>Two</title>two" : '<title>Host page</title><input id=f autofocus style="width:300px;height:30px"><script>document.getElementById("f").focus()</script>');
  });
  const pagePort = await new Promise<number>((resolve) => page.listen(0, "127.0.0.1", () => resolve((page.address() as { port: number }).port)));
  t.after(() => page.close());

  const chromeDir = join(home, "browsers");
  const tabs = createHostBrowserTabs({ chrome: { dir: chromeDir }, quietMs: 2_000 });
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
  const pair = async (name: string, scopes?: string[]) => {
    const started = await host.startPairing(scopes as never);
    const code = started.pairing!.code.replace(/[^A-Za-z0-9]/gu, "");
    const paired = await call(port, "POST", "/api/v1/pair", undefined, { code, deviceName: name });
    assert.equal(paired.status, 200, JSON.stringify(paired.json));
    return paired.json.token as string;
  };
  const a = await pair("Phone A");
  const b = await pair("Laptop B");
  const r = await pair("Watcher R", ["orchestration:read"]);

  assert.equal(await pinnedChromeState({ dir: chromeDir }), "missing", "nothing is downloaded before the first tab");
  const empty = await call(port, "GET", "/api/v1/browser/tabs", a);
  assert.deepEqual([empty.status, empty.json.tabs, empty.json.chrome], [200, [], "missing"]);

  // The first tab downloads and verifies the pinned Chrome, then opens a localhost page on the host.
  const started = Date.now();
  const opened = await call(port, "POST", "/api/v1/browser/tabs", a, { url: `http://localhost:${pagePort}/` });
  assert.equal(opened.status, 201, JSON.stringify(opened.json));
  const tabId = opened.json.id as string;
  assert.equal(opened.json.title, "Host page");
  assert.ok(requests.some((h) => h.startsWith("localhost:")), "the host's Chrome fetched localhost from the host");
  assert.equal(await pinnedChromeState({ dir: chromeDir }), "ready");
  const marker = await readFile(join(chromeDir, PINNED_CHROME_VERSION, pinnedChromeBuild()!.platform, ".verified"), "utf8");
  assert.equal(marker, pinnedChromeBuild()!.sha256, "the verified marker holds the pinned SHA-256");
  console.log(`first tab (download + open) took ${Math.round((Date.now() - started) / 1000)} s`);

  // Every device lists the same tab, including a read-only one.
  for (const token of [a, b, r]) {
    const list = await call(port, "GET", "/api/v1/browser/tabs", token);
    assert.deepEqual(list.json.tabs.map((x: { id: string; title: string }) => [x.id, x.title]), [[tabId, "Host page"]]);
    assert.equal(list.json.chrome, "ready");
  }
  // The agent keeps using the tab while nobody is attached (devices only count while they are active).
  const moved = await tabs.tabs.agentNavigate(tabId, `http://localhost:${pagePort}/two`);
  assert.ok("id" in moved && moved.title === "Two");
  assert.equal(await tabs.tabs.agentEvaluate(tabId, "document.title"), "Two");
  await tabs.tabs.agentNavigate(tabId, `http://localhost:${pagePort}/`);

  // Control lease: take before typing, one device at a time, read-only never.
  assert.equal((await call(port, "POST", `/api/v1/browser/tabs/${tabId}/input`, b, { kind: "text", text: "x" })).status, 409, "typing without control is refused");
  assert.equal((await call(port, "POST", `/api/v1/browser/tabs/${tabId}/control`, b, { action: "take" })).status, 200);
  assert.equal((await call(port, "POST", `/api/v1/browser/tabs/${tabId}/control`, a, { action: "take" })).status, 409, "a second device is refused");
  assert.equal((await call(port, "POST", `/api/v1/browser/tabs/${tabId}/input`, a, { kind: "text", text: "x" })).status, 409);
  assert.equal((await call(port, "POST", `/api/v1/browser/tabs/${tabId}/input`, b, { kind: "text", text: "hello" })).status, 200);
  assert.equal(await tabs.tabs.agentEvaluate(tabId, "document.getElementById('f').value"), "hello", "the controlling device typed into the host's page");
  assert.equal((await call(port, "POST", `/api/v1/browser/tabs/${tabId}/control`, r, { action: "take" })).status, 403, "read-only cannot take control");
  assert.equal((await call(port, "POST", `/api/v1/browser/tabs/${tabId}/input`, r, { kind: "text", text: "z" })).status, 403);
  const frame = await call(port, "GET", `/api/v1/browser/tabs/${tabId}/frame`, r);
  assert.equal(frame.status, 200);
  assert.deepEqual([...frame.bytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], "read-only watches PNG frames");
  assert.equal((await call(port, "POST", `/api/v1/browser/tabs/${tabId}/control`, b, { action: "release" })).status, 200);
  assert.equal((await call(port, "POST", `/api/v1/browser/tabs/${tabId}/control`, a, { action: "take" })).status, 200, "after release another device may take it");
  assert.equal((await call(port, "POST", `/api/v1/browser/tabs/${tabId}/control`, a, { action: "release" })).status, 200);

  // A device that goes quiet frees its lease; the tab stays.
  assert.equal((await call(port, "POST", `/api/v1/browser/tabs/${tabId}/control`, b, { action: "take" })).status, 200);
  await new Promise((resolve) => setTimeout(resolve, 4_500));
  tabs.sweep();
  assert.equal((await call(port, "POST", `/api/v1/browser/tabs/${tabId}/control`, a, { action: "take" })).status, 200, "the quiet device's lease was freed");
  assert.equal(tabs.tabs.list().length, 1, "the tab outlived the device");
  assert.equal((await call(port, "POST", "/api/v1/browser/tabs", a, { url: "file:///etc/passwd" })).status, 400, "only http(s) opens");
  assert.equal((await call(port, "GET", "/api/v1/browser/tabs", undefined)).status, 401);

  // Downloaded once: with the network refusing, the pinned Chrome is reused; a wrong checksum is discarded.
  const again = await ensurePinnedChrome({ dir: chromeDir, fetchImpl: (async () => { throw new Error("must not download again"); }) as never });
  assert.ok(existsSync(again));
  const bad = join(home, "bad");
  await assert.rejects(
    ensurePinnedChrome({ dir: bad, fetchImpl: (async () => new Response(new Uint8Array(10))) as never }),
    /checksum|download failed/u,
  );
  assert.equal(await pinnedChromeState({ dir: bad }), "missing", "a download that does not match its pin leaves nothing behind");
  void stat; void writeFile;
});
