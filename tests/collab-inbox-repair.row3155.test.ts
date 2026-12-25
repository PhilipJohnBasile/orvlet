import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { COLLAB_WEB_ASSETS } from "../packages/desktop/src/main/collab/collabWebAssets.ts";

const turn = () => new Promise((resolve) => setTimeout(resolve, 0));

test("actual desktop factory forwards inbox upload/cancel/result to preload", async () => {
  const dom = new JSDOM("<body></body>", { url: "https://localhost/" });
  const previous = globalThis.window;
  const seen: unknown[] = [];
  const dispose = () => {};
  const bridge = new Proxy({
    onCollabInboxUpload: (fn: unknown) => { seen.push(fn); return dispose; },
    onCollabInboxCancel: (fn: unknown) => { seen.push(fn); return dispose; },
    reportCollabInboxResult: (result: unknown) => { seen.push(result); },
  }, { get: (obj, key) => key in obj ? obj[key as keyof typeof obj] : () => {} });
  Object.assign(dom.window, { orvlet: bridge });
  Object.assign(globalThis, { window: dom.window });
  try {
    const { createDesktopPlatform } = await import("../packages/desktop/src/renderer/src/desktopPlatform.ts");
    const platform = createDesktopPlatform({ isLocalDevelopmentRuntime: false });
    const handler = () => {};
    assert.equal(platform.onCollabInboxUpload?.(handler), dispose);
    assert.equal(platform.onCollabInboxCancel?.(handler), dispose);
    const result = { requestId: "request", outcome: "held" as const };
    platform.reportCollabInboxResult?.(result);
    assert.deepEqual(seen, [handler, handler, result]);
  } finally { Object.assign(globalThis, { window: previous }); dom.window.close(); }
});

test("mounted guest DOM preserves draft/files/selection and send lock across actual polls", async () => {
  const dom = new JSDOM('<div id="app"></div>', { url: "https://localhost/", runScripts: "outside-only" });
  const win = dom.window;
  const script = COLLAB_WEB_ASSETS["/app.js"]!.body;
  const tokenKey = /const TOKEN_KEY = "([^"]+)"/.exec(script)![1]!;
  win.sessionStorage.setItem(tokenKey, "test-token");
  const polls: Array<(value: unknown) => void> = [];
  let post: ((value: unknown) => void) | undefined;
  let posts = 0;
  win.fetch = (async (url: string) => {
    if (url.includes("inbox")) { posts++; return new Promise((resolve) => { post = resolve; }); }
    return new Promise((resolve) => polls.push(resolve));
  }) as never;
  const view = { version: 1, role: "viewer", feed: [], task: { title: "Task", status: "idle", items: [] } };
  const response = (data: unknown) => ({ ok: true, status: 200, json: async () => data });
  try {
    win.eval(script);
    polls.shift()!(response(view)); await turn();
    const field = win.document.querySelector("textarea")!;
    const input = win.document.querySelector('input[type="file"]')! as HTMLInputElement;
    field.value = "Please inspect"; field.focus(); field.setSelectionRange(2, 6);
    const files = [new win.File(["bytes"], "notes.txt", { type: "text/plain" })];
    Object.defineProperty(input, "files", { value: files });
    polls.shift()!(response({ ...view, version: 2 })); await turn();
    assert.equal(win.document.querySelector("textarea"), field);
    assert.equal(field.value, "Please inspect");
    assert.equal(field.selectionStart, 2); assert.equal(field.selectionEnd, 6);
    assert.equal(win.document.querySelector('input[type="file"]'), input);
    const form = field.closest("form")!;
    form.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
    for (let i = 0; i < 10 && !post; i++) await turn();
    assert.equal(posts, 1);
    polls.shift()!(response({ ...view, version: 3 })); await turn();
    const button = win.document.querySelector('button[type="submit"]')! as HTMLButtonElement;
    assert.equal(button.disabled, true);
    form.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
    await turn(); assert.equal(posts, 1);
    post!({ ok: false, status: 503, json: async () => ({ error: "Try again" }) }); await turn();
    assert.equal(field.value, "Please inspect"); assert.equal(input.files, files);
    assert.match(form.textContent!, /Try again/);
    form.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
    for (let i = 0; i < 10 && posts < 2; i++) await turn();
    post!(response({ ok: true, held: true })); await turn();
    assert.equal(field.value, ""); assert.match(form.textContent!, /Waiting for the host/);
  } finally { win.close(); }
});
