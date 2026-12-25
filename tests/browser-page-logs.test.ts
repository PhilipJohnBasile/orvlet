// Console and network logs for the agent (specs/browser-use.md, "Console and network logs").
// Run with: pnpm exec tsx --test --experimental-test-module-mocks tests/browser-page-logs.test.ts
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import {
  browserCommandResultSchema,
  browserCommandSchema,
  matchesBrowserUrlPattern,
} from "../packages/shared/src/browser-use/index.ts";

const guests = new Map<number, FakeGuest>();

type Listener = (...args: unknown[]) => void;

class FakeGuest {
  attached = false;
  readonly listeners = new Map<string, Listener[]>();
  readonly cdpListeners: Array<(event: unknown, method: string, params: unknown) => void> = [];
  readonly bodies = new Map<string, { body: string; base64Encoded: boolean }>();
  readonly sent: string[] = [];
  readonly hostWebContents = { getZoomFactor: () => 1 };
  readonly mainFrame = {} as never;
  readonly debugger = {
    isAttached: () => this.attached,
    attach: () => {
      this.attached = true;
    },
    detach: () => {
      this.attached = false;
    },
    sendCommand: async (method: string, params?: { requestId?: string }) => {
      if (!this.attached) throw new Error("debugger is not attached");
      this.sent.push(method);
      if (method === "Network.getResponseBody") {
        const body = this.bodies.get(params?.requestId ?? "");
        if (!body) throw new Error("No resource with given identifier found");
        return body;
      }
      return {};
    },
    on: (
      _event: "message",
      listener: (event: unknown, method: string, params: unknown) => void,
    ) => {
      this.cdpListeners.push(listener);
    },
    removeListener: (
      _event: "message",
      listener: (event: unknown, method: string, params: unknown) => void,
    ) => {
      const index = this.cdpListeners.indexOf(listener);
      if (index >= 0) this.cdpListeners.splice(index, 1);
    },
  };
  readonly navigationHistory = {
    canGoBack: () => false,
    canGoForward: () => false,
    goBack() {},
    goForward() {},
    getAllEntries: () => [],
    getActiveIndex: () => 0,
    restore: async () => undefined,
  };
  readonly session = { on() {}, removeListener() {} };

  constructor(readonly id: number) {
    guests.set(id, this);
  }
  on(event: string, listener: Listener) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
  }
  removeListener(event: string, listener: Listener) {
    this.listeners.set(
      event,
      (this.listeners.get(event) ?? []).filter((candidate) => candidate !== listener),
    );
  }
  emit(event: string, ...args: unknown[]) {
    for (const listener of this.listeners.get(event) ?? []) listener(...args);
  }
  cdp(method: string, params: unknown) {
    for (const listener of this.cdpListeners.slice()) listener({}, method, params);
  }
  getType() {
    return "webview";
  }
  isDestroyed() {
    return false;
  }
  getZoomFactor() {
    return 1;
  }
  setZoomFactor() {}
  getURL() {
    return "http://localhost:4000/app";
  }
  getTitle() {
    return "App";
  }
  once() {}
  stop() {}
  close() {}
  reload() {}
  async loadURL() {}
  async capturePage() {
    return { toPNG: () => Buffer.alloc(0) };
  }
  async executeJavaScript() {
    return { width: 1200, height: 800 };
  }
}

mock.module("electron", {
  namedExports: {
    webContents: { fromId: (id: number) => guests.get(id) },
  },
});

const { BrowserPageLogStore, readConsoleMessageEvent } =
  await import("../packages/desktop/src/main/browserView/browserPageLogs.js");
const { BrowserGuestManager } =
  await import("../packages/desktop/src/main/browserView/browserGuestManager.js");

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function request(
  store: InstanceType<typeof BrowserPageLogStore>,
  id: string,
  url: string,
  extra = {},
) {
  store.handleCdpEvent("Network.requestWillBeSent", {
    requestId: id,
    type: "Fetch",
    wallTime: 1_700_000_000,
    timestamp: 10,
    request: {
      url,
      method: "GET",
      headers: { Authorization: "Bearer secret", Accept: "application/json" },
    },
    ...extra,
  });
}

test("console messages filter by minimum level, since and limit", () => {
  let now = 1_000;
  const store = new BrowserPageLogStore({ now: () => now });
  store.recordConsole({ level: "debug", text: "noise" });
  store.recordConsole({
    level: "info",
    text: "hello",
    url: "https://user:pw@example.com/a.js",
    lineNumber: 3,
  });
  now = 2_000;
  store.recordConsole({ level: "warning", text: "careful" });
  store.recordConsole({ level: "error", text: "Uncaught TypeError: boom" });

  assert.deepEqual(
    store.consoleMessages().map((message) => message.text),
    ["hello", "careful", "Uncaught TypeError: boom"],
  );
  assert.equal(store.consoleMessages({ level: "debug" }).length, 4);
  assert.deepEqual(
    store.consoleMessages({ level: "error" }).map((message) => message.level),
    ["error"],
  );
  assert.deepEqual(
    store.consoleMessages({ since: 2_000 }).map((message) => message.text),
    ["careful", "Uncaught TypeError: boom"],
  );
  assert.deepEqual(
    store.consoleMessages({ limit: 1 }).map((message) => message.text),
    ["Uncaught TypeError: boom"],
  );
  assert.equal(store.consoleMessages()[0]?.url, "https://example.com/a.js");
});

test("the console buffer keeps only the newest entries", () => {
  const store = new BrowserPageLogStore({ capacity: 3 });
  for (let index = 0; index < 5; index += 1)
    store.recordConsole({ level: "info", text: `m${index}` });
  assert.deepEqual(
    store.consoleMessages().map((message) => message.text),
    ["m2", "m3", "m4"],
  );
});

test("Electron console events are read from the event object and positional arguments", () => {
  assert.deepEqual(
    readConsoleMessageEvent([{ level: "error", message: "x", lineNumber: 4, sourceId: "s.js" }]),
    { level: "error", text: "x", url: "s.js", lineNumber: 4 },
  );
  assert.deepEqual(readConsoleMessageEvent([{}, 2, "warn", 9, "w.js"]), {
    level: 2,
    text: "warn",
    lineNumber: 9,
    url: "w.js",
  });
});

test("requests record status, failures, timing and redacted headers", async () => {
  const store = new BrowserPageLogStore();
  request(store, "1.1", "https://example.com/api/items");
  store.handleCdpEvent("Network.requestWillBeSentExtraInfo", {
    requestId: "1.1",
    headers: { cookie: "sid=abc", "x-trace": "1" },
  });
  store.handleCdpEvent("Network.responseReceived", {
    requestId: "1.1",
    type: "Fetch",
    response: {
      status: 500,
      statusText: "Internal Server Error",
      mimeType: "application/json",
      headers: { "Set-Cookie": "sid=new", "content-type": "application/json" },
    },
  });
  store.handleCdpEvent("Network.loadingFinished", { requestId: "1.1", timestamp: 10.25 });
  request(store, "1.2", "http://127.0.0.1:9/down");
  store.handleCdpEvent("Network.loadingFailed", {
    requestId: "1.2",
    errorText: "net::ERR_CONNECTION_REFUSED",
    timestamp: 11,
  });
  request(store, "1.3", "https://example.com/ok.css", { type: "Stylesheet" });
  store.handleCdpEvent("Network.responseReceived", {
    requestId: "1.3",
    response: { status: 200, mimeType: "text/css", headers: {} },
  });

  const all = store.networkRequests();
  assert.equal(all.length, 3);
  const [items, down] = all;
  assert.equal(items?.status, 500);
  assert.equal(items?.durationMs, 250);
  assert.equal(items?.timestamp, 1_700_000_000_000);
  assert.deepEqual(items?.requestHeaders, { cookie: "[redacted]", "x-trace": "1" });
  assert.equal(items?.responseHeaders?.["Set-Cookie"], "[redacted]");
  assert.equal(down?.failed, true);
  assert.equal(down?.errorText, "net::ERR_CONNECTION_REFUSED");

  assert.deepEqual(
    store.networkRequests({ failedOnly: true }).map((record) => record.requestId),
    ["1.1", "1.2"],
  );
  assert.deepEqual(
    store.networkRequests({ urlPattern: "/API/" }).map((record) => record.requestId),
    ["1.1"],
  );
  assert.deepEqual(
    store.networkRequests({ urlPattern: "https://example.com/*.css" }).map((r) => r.requestId),
    ["1.3"],
  );
  // Results are validated by the same schema the protocol uses.
  assert.equal(
    browserCommandResultSchema.safeParse({ ok: true, networkRequests: all, elapsedMs: 1 }).success,
    true,
  );
});

test("text bodies are retained, capped and refused for binary or failed requests", async () => {
  const fetched: string[] = [];
  const store = new BrowserPageLogStore({ bodyMaxChars: 5 });
  const fetchBody = async (id: string) => {
    fetched.push(id);
    return { body: '{"error":"database unavailable"}', base64Encoded: false };
  };
  request(store, "2.1", "https://example.com/api");
  store.handleCdpEvent("Network.responseReceived", {
    requestId: "2.1",
    response: { status: 503, mimeType: "application/json", headers: {} },
  });
  store.handleCdpEvent("Network.loadingFinished", { requestId: "2.1" }, fetchBody);
  request(store, "2.2", "https://example.com/logo.png", { type: "Image" });
  store.handleCdpEvent("Network.responseReceived", {
    requestId: "2.2",
    response: { status: 200, mimeType: "image/png", headers: {} },
  });
  store.handleCdpEvent("Network.loadingFinished", { requestId: "2.2" }, fetchBody);
  await flush();

  assert.deepEqual(fetched, ["2.1"]);
  const body = await store.responseBody("2.1");
  assert.equal(body.ok, true);
  if (body.ok) {
    assert.equal(body.responseBody.body, '{"err');
    assert.equal(body.responseBody.truncated, true);
    assert.equal(body.responseBody.size, 32);
  }
  assert.equal(store.networkRequests()[0]?.bodyAvailable, true);
  const image = await store.responseBody("2.2");
  assert.equal(image.ok, false);
  assert.match(image.ok ? "" : image.message, /only text bodies/);
  const unknown = await store.responseBody("nope");
  assert.match(unknown.ok ? "" : unknown.message, /No recorded request/);
});

test("the body budget drops the oldest bodies first", async () => {
  const store = new BrowserPageLogStore({ bodyBudgetBytes: 10 });
  const fetchBody = async () => ({ body: "123456", base64Encoded: false });
  for (const id of ["3.1", "3.2"]) {
    request(store, id, `https://example.com/${id}`);
    store.handleCdpEvent("Network.responseReceived", {
      requestId: id,
      response: { status: 200, mimeType: "text/plain", headers: {} },
    });
    store.handleCdpEvent("Network.loadingFinished", { requestId: id }, fetchBody);
    await flush();
  }
  assert.deepEqual(
    store.networkRequests().map((record) => record.bodyAvailable),
    [false, true],
  );
});

test("URL patterns are substrings unless they contain a wildcard", () => {
  assert.equal(matchesBrowserUrlPattern("https://a.test/x/y", "X/Y"), true);
  assert.equal(matchesBrowserUrlPattern("https://a.test/x/y", "https://a.test/*"), true);
  assert.equal(matchesBrowserUrlPattern("https://a.test/x/y", "*.png"), false);
});

test("the command schema accepts the log commands and rejects unknown options", () => {
  assert.equal(
    browserCommandSchema.safeParse({ method: "consoleMessages", level: "error", since: 1 }).success,
    true,
  );
  assert.equal(
    browserCommandSchema.safeParse({ method: "networkRequests", failedOnly: true, limit: 500 })
      .success,
    true,
  );
  assert.equal(
    browserCommandSchema.safeParse({ method: "networkRequests", limit: 501 }).success,
    false,
  );
  assert.equal(
    browserCommandSchema.safeParse({ method: "consoleMessages", urlPattern: "x" }).success,
    false,
  );
  assert.equal(browserCommandSchema.safeParse({ method: "responseBody" }).success, false);
});

test("the in-app browser records a tab's console and requests and answers log commands", async () => {
  const guest = new FakeGuest(301);
  const context = {
    requestId: "req-new",
    windowId: 3,
    browserId: "iab:test",
    browserGeneration: 1,
    workspaceKey: "/work/app",
    sessionId: "session-logs",
    clientMode: "desktop-continuous" as const,
  };
  let manager: InstanceType<typeof BrowserGuestManager>;
  manager = new BrowserGuestManager(
    undefined,
    1_000,
    undefined,
    (tabId: string) => {
      setTimeout(() => {
        manager.attachGuest(tabId, 301, {
          windowId: 3,
          workspaceKey: "/work/app",
          sessionId: "session-logs",
          active: true,
        });
      }, 0);
    },
    undefined,
    undefined,
    undefined,
    undefined,
    {},
    undefined,
    60_000,
  );
  try {
    const created = await manager.execute(context, { method: "newTab" });
    assert.equal(created.ok, true, JSON.stringify(created));
    const tabId = created.tab?.tabId ?? "";
    await flush();
    assert.ok(guest.sent.includes("Network.enable"));

    guest.emit("console-message", {
      level: "error",
      message: "Uncaught Error: widget failed",
      lineNumber: 12,
      sourceId: "http://localhost:4000/app.js",
    });
    guest.cdp("Network.requestWillBeSent", {
      requestId: "9.1",
      type: "Fetch",
      request: { url: "http://localhost:4000/api/data", method: "POST", headers: {} },
    });
    guest.cdp("Network.responseReceived", {
      requestId: "9.1",
      type: "Fetch",
      response: { status: 404, statusText: "Not Found", mimeType: "text/plain", headers: {} },
    });
    guest.bodies.set("9.1", { body: "missing", base64Encoded: false });
    guest.cdp("Network.loadingFinished", { requestId: "9.1" });
    await flush();
    await flush();

    const consoleResult = await manager.execute(
      { ...context, requestId: "req-console" },
      { method: "consoleMessages", tabId, level: "error" },
    );
    assert.equal(consoleResult.ok, true, JSON.stringify(consoleResult));
    assert.equal(consoleResult.consoleMessages?.[0]?.text, "Uncaught Error: widget failed");

    const network = await manager.execute(
      { ...context, requestId: "req-network" },
      { method: "networkRequests", tabId, failedOnly: true },
    );
    assert.equal(network.networkRequests?.[0]?.status, 404);
    const body = await manager.execute(
      { ...context, requestId: "req-body" },
      { method: "responseBody", tabId, requestId: "9.1" },
    );
    assert.equal(body.responseBody?.body, "missing");
    const missing = await manager.execute(
      { ...context, requestId: "req-missing" },
      { method: "responseBody", tabId, requestId: "0.0" },
    );
    assert.equal(missing.ok, false);
    assert.equal(missing.error?.code, "execution_error");
  } finally {
    manager.disposeAll();
  }
});
