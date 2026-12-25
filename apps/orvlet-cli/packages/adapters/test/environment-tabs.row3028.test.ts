// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/environment-tabs.row3028.test.ts
// Environment-owned browser tabs (specs/environment-browser-tabs.md, row 3028) in a real headless Chrome on this host.
// Skips (loudly) without a Chrome; set ORVLET_TEST_CHROME to choose one.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { test, after } from "node:test";
import { chromium, type Browser, type Page } from "playwright-core";
import { EnvironmentBrowserTabs, type TabDriver } from "../src/browser/environment-tabs.ts";

const chrome = process.env.ORVLET_TEST_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const available = existsSync(chrome);
if (!available) console.error(`SKIPPED: no Chrome at ${chrome}`);

let browser: Browser | undefined;
const pages = new Map<string, Page>();
const driver: TabDriver = {
  async open(url) {
    browser ??= await chromium.launch({ executablePath: chrome, headless: true });
    const page = await browser.newPage();
    await page.goto(url);
    const handle = `h${pages.size + 1}`;
    pages.set(handle, page);
    return { handle, title: await page.title(), url: page.url() };
  },
  async navigate(handle, url) { const p = pages.get(handle)!; await p.goto(url); return { title: await p.title(), url: p.url() }; },
  evaluate: async (handle, expression) => pages.get(handle)!.evaluate(expression),
  screenshot: async (handle) => new Uint8Array(await pages.get(handle)!.screenshot({ type: "png" })),
  type: async (handle, text) => pages.get(handle)!.keyboard.type(text),
  click: async (handle, x, y) => pages.get(handle)!.mouse.click(x, y),
  close: async (handle) => { await pages.get(handle)?.close(); pages.delete(handle); },
};
const requests: string[] = [];
const server = createServer((req, res) => {
  requests.push(req.headers.host ?? "");
  res.writeHead(200, { "content-type": "text/html" });
  res.end(req.url === "/two" ? "<title>Two</title>two" : '<title>Host page</title><input id=f autofocus style="width:300px;height:30px"><script>document.getElementById("f").focus()</script>');
});
const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
after(async () => { await browser?.close(); server.close(); });

test("tabs belong to the host: two devices list the same tabs, localhost resolves on the host, agents keep working with no device", { skip: !available }, async () => {
  const tabs = new EnvironmentBrowserTabs(driver);
  tabs.connect("phone", { readOnly: false });
  tabs.connect("laptop", { readOnly: false });
  const userTab = await tabs.open(`http://localhost:${port}/`, "user");
  assert.ok("id" in userTab);
  assert.equal(userTab.title, "Host page");
  assert.ok(requests.some((host) => host.startsWith("localhost:")), "the host's Chrome fetched localhost from the host's own server");
  const agentTab = await tabs.open(`http://localhost:${port}/two`, "agent");
  assert.ok("id" in agentTab);
  assert.deepEqual(tabs.list().map((t) => [t.openedBy, t.title]), [["user", "Host page"], ["agent", "Two"]]);
  tabs.disconnect("phone");
  tabs.disconnect("laptop");
  assert.equal(tabs.list().length, 2, "tabs outlive every device");
  const moved = await tabs.agentNavigate((userTab as { id: string }).id, `http://localhost:${port}/two`);
  assert.ok("id" in moved && moved.title === "Two", "an agent navigates a tab while no device is attached");
  assert.equal(await tabs.agentEvaluate((agentTab as { id: string }).id, "document.title"), "Two");
  assert.deepEqual(await tabs.open("file:///etc/passwd", "agent"), { refused: "unsafe-url" });
  assert.deepEqual(await tabs.open("javascript:alert(1)", "user"), { refused: "unsafe-url" });
});

test("a device takes control before typing and releases afterwards; read-only connections only watch", { skip: !available }, async () => {
  const tabs = new EnvironmentBrowserTabs(driver);
  tabs.connect("phone", { readOnly: false });
  tabs.connect("laptop", { readOnly: false });
  tabs.connect("viewer", { readOnly: true });
  const tab = (await tabs.open(`http://localhost:${port}/`, "user")) as { id: string };
  const value = () => tabs.agentEvaluate(tab.id, 'document.getElementById("f").value');
  assert.deepEqual(await tabs.input("phone", tab.id, { kind: "text", text: "no" }), { refused: "not-controller" });
  assert.deepEqual(tabs.takeControl("viewer", tab.id), { refused: "read-only" });
  assert.deepEqual(await tabs.input("viewer", tab.id, { kind: "text", text: "no" }), { refused: "read-only" });
  const frame = await tabs.frame("viewer", tab.id);
  assert.ok(frame instanceof Uint8Array && frame[0] === 0x89 && frame[1] === 0x50, "a read-only connection receives PNG frames");
  assert.deepEqual(tabs.takeControl("phone", tab.id), { ok: true });
  assert.deepEqual(tabs.takeControl("laptop", tab.id), { refused: "held-by-other" });
  assert.deepEqual(await tabs.input("laptop", tab.id, { kind: "text", text: "no" }), { refused: "not-controller" });
  assert.deepEqual(await tabs.input("phone", tab.id, { kind: "text", text: "typed" }), { ok: true });
  assert.equal(await value(), "typed");
  assert.deepEqual(tabs.releaseControl("laptop", tab.id), { refused: "not-controller" });
  assert.deepEqual(tabs.releaseControl("phone", tab.id), { ok: true });
  assert.deepEqual(await tabs.input("phone", tab.id, { kind: "text", text: "late" }), { refused: "not-controller" });
  assert.equal(await value(), "typed", "nothing typed after release");
  assert.deepEqual(tabs.takeControl("laptop", tab.id), { ok: true });
  tabs.disconnect("laptop");
  assert.deepEqual(tabs.takeControl("phone", tab.id), { ok: true }, "a disconnect frees the lease");
});
