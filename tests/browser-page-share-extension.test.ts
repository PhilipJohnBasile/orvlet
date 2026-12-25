// Run with: pnpm exec tsx --test tests/browser-page-share-extension.test.ts
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";

const dir = join(import.meta.dirname, "../packages/desktop/resources/orvlet-chrome-extension");
const { createPageShare } = createRequire(import.meta.url)(join(dir, "page-share.js")) as {
  createPageShare: (chrome: unknown, post: (v: unknown) => void) => {
    handleRequest(m: unknown): Promise<void>;
    install(): void;
  };
};

type Fn = (...args: any[]) => void;
function fakeChrome(opts: { granted?: boolean; tabs?: unknown[]; text?: unknown; scriptError?: boolean } = {}) {
  const calls = { query: 0, execute: 0 };
  const menus: any[] = [];
  let installed: Fn = () => undefined;
  let clicked: Fn = () => undefined;
  const chrome = {
    permissions: { contains: (_p: unknown, cb: (ok: boolean) => void) => cb(opts.granted ?? true) },
    tabs: {
      query: async () => { calls.query++; return opts.tabs ?? []; },
      get: async (id: number) => {
        const tab = (opts.tabs ?? []).find((t: any) => t.id === id);
        if (!tab) throw new Error("no tab");
        return tab;
      },
    },
    scripting: {
      executeScript: async () => {
        calls.execute++;
        if (opts.scriptError) throw new Error("blocked");
        return [{ result: opts.text }];
      },
    },
    runtime: { onInstalled: { addListener: (f: Fn) => (installed = f) } },
    contextMenus: {
      removeAll: (cb: Fn) => cb(),
      create: (m: unknown) => menus.push(m),
      onClicked: { addListener: (f: Fn) => (clicked = f) },
    },
  };
  return { chrome, calls, menus, fireInstalled: () => installed(), click: (...a: unknown[]) => clicked(...a) };
}

const tabs = [
  { id: 1, title: "Docs", url: "https://example.com/a" },
  { id: 2, title: "Settings", url: "chrome://settings" },
  { id: 3, title: "Local", url: "file:///etc/hosts" },
  { id: 4, title: "Two", url: "http://example.org/" },
];

test("manifest: required permissions are debugger and contextMenus; tab and page access is optional", async () => {
  const m = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
  assert.deepEqual(m.permissions, ["debugger", "contextMenus"]);
  assert.deepEqual(m.optional_permissions, ["tabs", "scripting"]);
  assert.deepEqual(m.optional_host_permissions, ["<all_urls>"]);
  assert.deepEqual(m.host_permissions, ["http://127.0.0.1/*"]);
});

test("the debugger worker keeps no tab enumeration or scripting; page sharing is isolated", async () => {
  const worker = await readFile(join(dir, "service-worker.js"), "utf8");
  const share = await readFile(join(dir, "page-share.js"), "utf8");
  assert.doesNotMatch(worker, /chrome\.tabs\.query|chrome\.scripting|chrome\.cookies|chrome\.history/u);
  assert.doesNotMatch(share, /chrome\.debugger|fetch\(|XMLHttpRequest|WebSocket/u);
  assert.match(worker, /importScripts\("page-share\.js"\)/u);
});

test("listTabs returns only http(s) tabs and needs the user's permission", async () => {
  const sent: any[] = [];
  const f = fakeChrome({ tabs });
  await createPageShare(f.chrome, (v) => sent.push(v)).handleRequest({ id: 7, op: "listTabs" });
  assert.deepEqual(sent, [{ type: "pageResponse", id: 7, tabs: [
    { tabId: 1, title: "Docs", url: "https://example.com/a" },
    { tabId: 4, title: "Two", url: "http://example.org/" },
  ] }]);
  const denied = fakeChrome({ granted: false, tabs });
  const out: any[] = [];
  await createPageShare(denied.chrome, (v) => out.push(v)).handleRequest({ id: 8, op: "listTabs" });
  assert.match(out[0].error, /Allow tab mentions/u);
  assert.equal(denied.calls.query, 0);
});

test("tabText truncates, and refuses unreadable or closed tabs", async () => {
  const long = "x".repeat(100_050);
  const sent: any[] = [];
  await createPageShare(fakeChrome({ tabs, text: long }).chrome, (v) => sent.push(v)).handleRequest({ id: 1, op: "tabText", tabId: 1 });
  assert.equal(sent[0].page.text.length, 100_000);
  assert.equal(sent[0].page.truncated, true);
  assert.equal(sent[0].page.url, "https://example.com/a");

  const errs: any[] = [];
  const f = fakeChrome({ tabs, text: "t" });
  const share = createPageShare(f.chrome, (v) => errs.push(v));
  await share.handleRequest({ id: 2, op: "tabText", tabId: 2 });
  await share.handleRequest({ id: 3, op: "tabText", tabId: 99 });
  await share.handleRequest({ id: 4, op: "tabText" });
  assert.equal(errs[0].error, "This page cannot be read.");
  assert.match(errs[1].error, /no longer open/u);
  assert.match(errs[2].error, /invalid/u);
  assert.equal(f.calls.execute, 0);
  const blocked: any[] = [];
  await createPageShare(fakeChrome({ tabs, scriptError: true }).chrome, (v) => blocked.push(v)).handleRequest({ id: 5, op: "tabText", tabId: 1 });
  assert.equal(blocked[0].error, "This page cannot be read.");
});

test("context menu items are created and send only on a click", () => {
  const sent: any[] = [];
  const f = fakeChrome();
  createPageShare(f.chrome, (v) => sent.push(v)).install();
  f.fireInstalled();
  assert.deepEqual(f.menus.map((m) => m.id), ["orvlet-selection", "orvlet-ask"]);
  assert.deepEqual(sent, []);
  const tab = { id: 1, title: "Docs", url: "https://example.com/a" };
  f.click({ menuItemId: "orvlet-selection", selectionText: "hello" }, tab);
  f.click({ menuItemId: "orvlet-selection", selectionText: "" }, tab);
  f.click({ menuItemId: "orvlet-ask" }, tab);
  f.click({ menuItemId: "orvlet-ask", selectionText: "q" }, tab);
  f.click({ menuItemId: "orvlet-ask" }, { id: 2, title: "s", url: "chrome://settings" });
  assert.deepEqual(sent, [
    { type: "pageShare", kind: "selection", page: { title: "Docs", url: tab.url, text: "hello" } },
    { type: "pageShare", kind: "ask", page: { title: "Docs", url: tab.url } },
    { type: "pageShare", kind: "ask", page: { title: "Docs", url: tab.url, text: "q" } },
  ]);
});
