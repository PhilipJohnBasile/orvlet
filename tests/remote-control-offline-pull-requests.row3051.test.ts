// Run with: pnpm exec tsx --test tests/remote-control-offline-pull-requests.row3051.test.ts
// Row 3051 (specs/remote-control.md "Offline pull requests"): the phone page's real script (REMOTE_CONTROL_APP_JS) runs in
// a DOM with a fake Mac behind fetch. A pull request list and detail read once stay readable when the Mac cannot be
// reached and after a restart of the page, with the time they were saved; an answer from the Mac is never replaced by a
// saved copy; unsaved pages are not invented; signing out forgets everything; the cache is bounded.
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { REMOTE_CONTROL_APP_JS } from "../packages/desktop/src/main/remoteControl/remoteControlWebScript.ts";

const TOKEN_KEY = "orvlet-remote-control-token";
const LIST = { pullRequests: [
  { key: "w1~7", repository: "acme/app", number: 7, title: "Fix the parser", state: "open", author: "dev", updatedAt: "2026-11-04T10:00:00Z" },
  { key: "w1~8", repository: "acme/app", number: 8, title: "Never opened", state: "open", author: "dev", updatedAt: "2026-11-04T11:00:00Z" },
] };
const DETAIL = { ...LIST.pullRequests[0], body: "Parser fix body", guide: "Review guide: start with parse.ts", files: [{ path: "parse.ts", additions: 3, deletions: 1 }], diffPages: ["@@ -1 +1 @@\n-old line\n+new line"] };

interface Mac { online: boolean; detail404: boolean }

function response(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

async function openPage(mac: Mac, storage: Map<string, string>): Promise<{ dom: JSDOM; text: () => string; settle: (until: () => boolean) => Promise<void> }> {
  const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: "https://mac.local:8443/", runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;
  for (const [key, value] of storage) window.localStorage.setItem(key, value);
  window.confirm = () => true;
  window.scrollTo = () => undefined;
  (window as unknown as { fetch: unknown }).fetch = async (input: string) => {
    if (!mac.online) throw new TypeError("Failed to fetch");
    const path = String(input).replace("/api/v1/", "");
    if (path === "session") return response(200, { device: { id: "dev1", name: "Phone" }, host: { name: "Mac", version: "1" } });
    if (path.startsWith("tasks")) return new Promise(() => undefined); // the long poll waits for a change
    if (path === "artifacts") return response(404, { error: "none" });
    if (path === "pull-requests") return response(200, LIST);
    if (path === "pull-requests/w1~7") return mac.detail404 ? response(404, { error: "That pull request is not available on your Mac." }) : response(200, DETAIL);
    if (path === "pull-requests/w1~8") return response(200, { ...LIST.pullRequests[1], body: "", guide: null, files: [], diffPages: [] });
    if (path === "signout") return response(200, {});
    return response(404, { error: "not found" });
  };
  window.eval(REMOTE_CONTROL_APP_JS);
  const text = () => window.document.body.textContent ?? "";
  const settle = async (until: () => boolean) => {
    for (let i = 0; i < 100; i += 1) {
      if (until()) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.fail(`timed out; page shows: ${text().slice(0, 300)}`);
  };
  return { dom, text, settle };
}

const dump = (dom: JSDOM) => new Map(Array.from({ length: dom.window.localStorage.length }, (_, i) => dom.window.localStorage.key(i)!).map((key) => [key, dom.window.localStorage.getItem(key)!]));
const button = (dom: JSDOM, selector: string) => dom.window.document.querySelector(selector) as HTMLElement | null;

test("a pull request read once stays readable offline and after a restart, with when it was saved", async () => {
  const mac: Mac = { online: true, detail404: false };
  const first = await openPage(mac, new Map([[TOKEN_KEY, "tok"]]));
  await first.settle(() => first.text().includes("Fix the parser"));
  assert.equal(first.text().includes("Offline"), false, "online: no offline note");
  button(first.dom, '[data-pr-key="w1~7"]')!.click();
  await first.settle(() => first.text().includes("start with parse.ts"));
  assert.ok(first.text().includes("+new line") && first.text().includes("parse.ts · +3"));
  assert.equal(first.text().includes("Offline: saved"), false);
  const saved = dump(first.dom);
  first.dom.window.close();

  // Restart with no connection to the Mac: the saved list and the opened pull request are readable.
  mac.online = false;
  const second = await openPage(mac, saved);
  await second.settle(() => second.text().includes("Fix the parser"));
  assert.match(second.text(), /Offline: saved/u);
  button(second.dom, '[data-pr-key="w1~7"]')!.click();
  await second.settle(() => second.text().includes("start with parse.ts"));
  assert.match(second.text(), /Offline: saved .* Submitting a review or an action needs a connection/u);
  assert.ok(second.text().includes("+new line"), "the diff page is readable offline");

  // A pull request that was never opened is not invented.
  button(second.dom, 'header .link')!.click();
  await second.settle(() => second.text().includes("Never opened"));
  button(second.dom, '[data-pr-key="w1~8"]')!.click();
  await second.settle(() => second.text().includes("not saved on this phone"));

  // Reconnect: the page refreshes without the offline note.
  mac.online = true;
  button(second.dom, 'header .link')!.click();
  await second.settle(() => second.text().includes("Never opened"));
  second.dom.window.dispatchEvent(new second.dom.window.Event("online"));
  await second.settle(() => !second.text().includes("Offline: saved"));
  second.dom.window.close();
});

test("an answer from the Mac is never replaced by a saved copy, sign-out forgets everything, and the cache is bounded", async () => {
  const mac: Mac = { online: true, detail404: false };
  const page = await openPage(mac, new Map([[TOKEN_KEY, "tok"]]));
  await page.settle(() => page.text().includes("Fix the parser"));
  button(page.dom, '[data-pr-key="w1~7"]')!.click();
  await page.settle(() => page.text().includes("start with parse.ts"));
  button(page.dom, 'header .link')!.click();
  await page.settle(() => page.text().includes("Fix the parser"));

  // The Mac answers 404 for the pull request: the saved copy is not shown in its place.
  mac.detail404 = true;
  button(page.dom, '[data-pr-key="w1~7"]')!.click();
  await page.settle(() => page.text().includes("not available on your Mac"));
  assert.equal(page.text().includes("start with parse.ts"), false);

  // Bounded: many saved pages never exceed the entry limit.
  for (let index = 0; index < 80; index += 1) page.dom.window.localStorage.setItem(`orvlet-rc-offline:dev1:pull-requests/fill-${index}`, JSON.stringify({ savedAt: index, data: { filler: "x".repeat(50) } }));
  mac.detail404 = false;
  button(page.dom, 'header .link')!.click();
  await page.settle(() => page.text().includes("Fix the parser"));
  button(page.dom, '[data-pr-key="w1~7"]')!.click();
  await page.settle(() => page.text().includes("start with parse.ts"));
  const entries = Array.from({ length: page.dom.window.localStorage.length }, (_, i) => page.dom.window.localStorage.key(i)!).filter((key) => key.startsWith("orvlet-rc-offline:dev1:"));
  assert.ok(entries.length <= 60, `kept ${entries.length} entries`);
  assert.ok(entries.includes("orvlet-rc-offline:dev1:pull-requests/w1~7"), "the newest page is kept");

  // Sign out forgets the device and every saved page.
  button(page.dom, 'header .link')!.click();
  await page.settle(() => page.text().includes("Sign out"));
  Array.from(page.dom.window.document.querySelectorAll("header button")).find((node) => node.textContent === "Sign out")!.dispatchEvent(new page.dom.window.MouseEvent("click", { bubbles: true }));
  await page.settle(() => page.text().includes("Pair this device"));
  const left = Array.from({ length: page.dom.window.localStorage.length }, (_, i) => page.dom.window.localStorage.key(i)!).filter((key) => key.startsWith("orvlet-rc-offline:"));
  assert.deepEqual(left, [], "nothing saved remains after sign-out");
  page.dom.window.close();
});
