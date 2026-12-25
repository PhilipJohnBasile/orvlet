// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/remote-tab-bridge.row3055.test.ts
// Remote tab bridge (row 3055) in a real headless Chrome: clipboard, file picker, download hold/revoke, popup, audio.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { after, test } from "node:test";
import { chromium, type Browser, type Page } from "playwright-core";
import { MUTE_AUDIO_ARG, RemoteTabBridge, type BridgeEvent } from "../src/browser/remote-tab-bridge.ts";

const chrome = process.env.ORVLET_TEST_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const available = existsSync(chrome);
if (!available) console.error(`SKIPPED: no Chrome at ${chrome}`);
const html = `<title>Bridge</title><textarea id=t>hello world</textarea><input type=file id=f>
<a id=d href="/file.bin" download>download</a><a id=p href="/popup" target=_blank>popup</a>`;
const server = createServer((req, res) => {
  if (req.url === "/file.bin") { res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="report.bin"' }); res.end(Buffer.from("DOWNLOADED-BYTES")); return; }
  res.writeHead(200, { "content-type": "text/html" });
  res.end(req.url === "/popup" ? "<title>Popup</title>popup page" : html);
});
const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
let browser: Browser | undefined;
after(async () => { await browser?.close(); server.close(); });

test("the five behaviours reach the controlling device only, with downloads held on the host", { skip: !available, timeout: 60_000 }, async () => {
  browser = await chromium.launch({ executablePath: chrome, headless: true, args: [MUTE_AUDIO_ARG] });
  const events: Array<[string, BridgeEvent]> = [];
  let controller: string | null = "phone";
  const popups: Page[] = [];
  const bridge = new RemoteTabBridge({
    controllerOf: () => controller,
    emit: (device, event) => events.push([device, event]),
    openPopup: (page) => (popups.push(page), `popup-${popups.length}`),
  });
  const page = await browser.newPage();
  await bridge.attach("tab1", page);
  await page.goto(`http://localhost:${port}/`);
  const wait = async (predicate: () => boolean, label: string) => { const end = Date.now() + 15_000; while (Date.now() < end) { if (predicate()) return; await new Promise((r) => setTimeout(r, 50)); } throw new Error(`timed out: ${label}`); };

  // Copy and cut go to the controller's clipboard.
  await page.focus("#t");
  await page.evaluate(() => (document.getElementById("t") as HTMLTextAreaElement).setSelectionRange(0, 5));
  await page.evaluate(() => document.execCommand("copy"));
  await wait(() => events.some(([, e]) => e.kind === "clipboard"), "copy event");
  assert.deepEqual(events.find(([, e]) => e.kind === "clipboard"), ["phone", { kind: "clipboard", tabId: "tab1", action: "copy", text: "hello" }]);
  await page.evaluate(() => document.execCommand("cut"));
  await wait(() => events.some(([, e]) => e.kind === "clipboard" && e.action === "cut"), "cut event");
  assert.equal(await page.inputValue("#t"), " world", "cut removed the text in the page");

  // A page file picker opens on the device; its bytes go to the page.
  await page.click("#f");
  await wait(() => events.some(([, e]) => e.kind === "file-picker"), "picker request");
  const picker = events.find(([, e]) => e.kind === "file-picker")![1] as Extract<BridgeEvent, { kind: "file-picker" }>;
  assert.equal(await bridge.answerPicker(picker.requestId, [{ name: "from-device.txt", mimeType: "text/plain", bytes: new TextEncoder().encode("device file") }]), true);
  assert.equal(await page.evaluate(() => (document.getElementById("f") as HTMLInputElement).files?.[0]?.name), "from-device.txt");
  assert.equal(await page.evaluate(() => (document.getElementById("f") as HTMLInputElement).files?.[0]?.text()), "device file");

  // A download is offered; the bytes stay on the host until accepted; closing the tab revokes an unaccepted offer.
  await page.click("#d");
  await wait(() => events.some(([, e]) => e.kind === "download"), "download offer");
  const offer = events.find(([, e]) => e.kind === "download")![1] as Extract<BridgeEvent, { kind: "download" }>;
  assert.equal(offer.name, "report.bin");
  assert.equal(offer.size, "DOWNLOADED-BYTES".length);
  assert.equal(bridge.hasDownload(offer.downloadId), true);
  const accepted = await bridge.acceptDownload(offer.downloadId);
  assert.equal(new TextDecoder().decode(accepted!.bytes), "DOWNLOADED-BYTES");
  assert.equal(bridge.hasDownload(offer.downloadId), false, "the host copy is gone after accepting");
  await page.click("#d");
  await wait(() => events.filter(([, e]) => e.kind === "download").length === 2, "second offer");
  const second = events.filter(([, e]) => e.kind === "download").at(-1)![1] as Extract<BridgeEvent, { kind: "download" }>;
  await bridge.tabClosed("tab1");
  assert.equal(bridge.hasDownload(second.downloadId), false);
  assert.ok(events.some(([, e]) => e.kind === "download-revoked" && e.downloadId === second.downloadId), "the outstanding offer was revoked");
  assert.equal(await bridge.acceptDownload(second.downloadId), null, "a revoked offer cannot be accepted");

  // A popup becomes its own tab.
  await page.click("#p");
  await wait(() => popups.length === 1, "popup tab");
  assert.ok(events.some(([, e]) => e.kind === "popup" && e.popupTabId === "popup-1"));
  assert.equal(await popups[0]!.title(), "Popup");

  // Nobody controls the tab: nothing is sent anywhere.
  controller = null;
  const before = events.length;
  await page.evaluate(() => { (document.getElementById("t") as HTMLTextAreaElement).select(); document.execCommand("copy"); });
  await page.waitForTimeout(500);
  assert.equal(events.length, before, "no event without a controlling device");

  // Audio: the host's Chrome runs muted, and the bridge has no audio event kind.
  const args = execFileSync("ps", ["-axo", "args"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  assert.ok(args.split("\n").some((line) => line.includes(chrome) && line.includes(MUTE_AUDIO_ARG)), "Chrome runs with --mute-audio");
  assert.equal(new Set(events.map(([, e]) => e.kind)).has("audio" as never), false);
  await bridge.dispose();
});
