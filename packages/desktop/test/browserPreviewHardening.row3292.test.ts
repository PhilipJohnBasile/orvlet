// CPU-only verification for row #3292 (specs/browser-use.md):
// open shadow-root picking, bounded PageWorld extraction, human-picking Input.* pause,
// offscreen focus emulation lifecycle, cross-site frame-local pointer routing, and POST popups.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import vm from "node:vm";
import {
  BROWSER_HUMAN_PICKING_PAUSED_MESSAGE,
  PlatformChannels,
  isBrowserAgentInputCdpMethod,
  pickElementAtPoint,
  type ShadowPickScope,
} from "@orvlet/shared";
import {
  ELEMENT_AT_POINT_SCRIPT,
  SNAPSHOT_SCRIPT,
} from "../src/main/browserView/browserCommandScripts.js";
import { BrowserGuestFocusEmulationController, isGuestVisibleToUser } from "../src/main/browserView/browserFocusEmulation.js";
import { dispatchClickAt } from "../src/main/browserView/browserCommandInput.js";
import {
  extractBoundedPageElementContext,
  sanitizePageWorldElementContext,
} from "../src/preload/pageWorldContext.js";

const guests = new Map<number, FakeGuest>();
const openExternalCalls: string[] = [];

mock.module("electron", {
  namedExports: {
    webContents: { fromId: (id: number) => guests.get(id) },
    shell: {
      openExternal: async (url: string) => {
        openExternalCalls.push(url);
      },
    },
  },
});

const { BrowserGuestManager } = await import(
  "../src/main/browserView/browserGuestManager.js"
);
const {
  attachEmbeddedBrowserWindowOpenHandler,
  buildEmbeddedBrowserPostLoadOptions,
} = await import("../src/main/embeddedBrowserWindowOpen.js");

interface SyntheticNode {
  nodeType: number;
  tagName: string;
  id: string;
  type?: string;
  value?: string;
  textContent: string;
  parentElement: SyntheticNode | null;
  previousElementSibling: SyntheticNode | null;
  attrs: Record<string, string>;
  shadowRoot: SyntheticShadowRoot | null;
  rootNode: unknown;
  children: SyntheticNode[];
  getAttribute(name: string): string | null;
  getBoundingClientRect(): {
    x: number;
    y: number;
    top: number;
    left: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  };
  getRootNode(): unknown;
  matches(selector: string): boolean;
  querySelectorAll(selector: string): SyntheticNode[];
}

interface SyntheticShadowRoot extends ShadowPickScope<SyntheticNode> {
  nodeType: 11;
  host: SyntheticNode;
  children: SyntheticNode[];
  querySelectorAll(selector: string): SyntheticNode[];
}

function makeElement(
  tagName: string,
  options: {
    id?: string;
    text?: string;
    attrs?: Record<string, string>;
    type?: string;
    value?: string;
    rootNode?: unknown;
  } = {},
): SyntheticNode {
  const attrs: Record<string, string> = { ...options.attrs };
  if (options.id) attrs.id = options.id;
  if (options.type) attrs.type = options.type;
  const node: SyntheticNode = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    id: options.id ?? "",
    ...(options.type !== undefined ? { type: options.type } : {}),
    ...(options.value !== undefined ? { value: options.value } : {}),
    textContent: options.text ?? "",
    parentElement: null,
    previousElementSibling: null,
    attrs,
    shadowRoot: null,
    rootNode: options.rootNode ?? null,
    children: [],
    getAttribute(name: string) {
      return name in attrs ? (attrs[name] ?? null) : null;
    },
    getBoundingClientRect() {
      return { x: 10, y: 20, top: 20, left: 10, right: 110, bottom: 60, width: 100, height: 40 };
    },
    getRootNode() {
      return node.rootNode;
    },
    matches(selector: string) {
      const lowerTag = node.tagName.toLowerCase();
      return selector
        .split(",")
        .map((part) => part.trim())
        .some((part) => {
          if (part === "*") return true;
          if (part === lowerTag) return true;
          if (part === "a[href]") return lowerTag === "a" && attrs.href !== undefined;
          if (part === "[role]") return attrs.role !== undefined;
          if (part === "[aria-label]") return attrs["aria-label"] !== undefined;
          return false;
        });
    },
    querySelectorAll(selector: string) {
      const out: SyntheticNode[] = [];
      const walk = (list: SyntheticNode[]) => {
        for (const child of list) {
          if (selector === "*" || child.matches(selector)) out.push(child);
          walk(child.children);
        }
      };
      walk(node.children);
      return out;
    },
  };
  return node;
}

test("pickElementAtPoint skips excluded overlays, enforces scope containment, pierces nested open shadow roots, and stops at closed hosts", () => {
  interface MockEl {
    readonly id: string;
    readonly shadowRoot: ShadowPickScope<MockEl> | null;
    readonly overlay?: boolean;
  }

  const overlay: MockEl = { id: "overlay", shadowRoot: null, overlay: true };
  const deepButton: MockEl = { id: "deep-btn", shadowRoot: null };
  const innerShadow: ShadowPickScope<MockEl> = {
    elementsFromPoint: () => [overlay, deepButton],
    contains: (el) => el === deepButton,
  };
  const innerHost: MockEl = { id: "inner-host", shadowRoot: innerShadow };
  const outerShadow: ShadowPickScope<MockEl> = {
    elementsFromPoint: () => [overlay, innerHost],
    contains: (el) => el === innerHost,
  };
  const outerHost: MockEl = { id: "outer-host", shadowRoot: outerShadow };
  const closedHost: MockEl = { id: "closed-host", shadowRoot: null };

  const docScope: ShadowPickScope<MockEl> = {
    elementsFromPoint: (x) => (x < 50 ? [overlay, outerHost] : [overlay, closedHost]),
    contains: (el) => el === overlay || el === outerHost || el === closedHost,
  };

  const pickedOpen = pickElementAtPoint(docScope, 25, 25, (el) => el.overlay === true);
  assert.equal(pickedOpen?.id, "deep-btn");

  const pickedClosed = pickElementAtPoint(docScope, 75, 25, (el) => el.overlay === true);
  assert.equal(pickedClosed?.id, "closed-host");
});

test("ELEMENT_AT_POINT_SCRIPT and SNAPSHOT_SCRIPT pierce nested open shadow roots while preserving password redaction", () => {
  const doc = {
    title: "Shadow Fixture",
    documentElement: { clientWidth: 1280, clientHeight: 720 },
    body: null as SyntheticNode | null,
    elementsFromPoint: (_x: number, _y: number) => [] as SyntheticNode[],
    contains: (_node: SyntheticNode) => false,
    querySelectorAll: (_sel: string) => [] as SyntheticNode[],
  };

  const body = makeElement("body", { rootNode: doc });
  doc.body = body;
  const host1 = makeElement("x-shell", { id: "host1", rootNode: doc });
  host1.parentElement = body;
  body.children.push(host1);

  const shadow1: SyntheticShadowRoot = {
    nodeType: 11,
    host: host1,
    children: [],
    elementsFromPoint: () => [host1, host2],
    contains: (el) => el === host2,
    querySelectorAll(sel: string) {
      const out: SyntheticNode[] = [];
      for (const c of shadow1.children) {
        if (sel === "*" || c.matches(sel)) out.push(c);
        out.push(...c.querySelectorAll(sel));
      }
      return out;
    },
  };
  host1.shadowRoot = shadow1;

  const host2 = makeElement("x-card", { id: "host2", rootNode: shadow1 });
  shadow1.children.push(host2);

  const shadow2: SyntheticShadowRoot = {
    nodeType: 11,
    host: host2,
    children: [],
    elementsFromPoint: () => [host2, deepButton],
    contains: (el) => el === deepButton || el === secretInput,
    querySelectorAll(sel: string) {
      const out: SyntheticNode[] = [];
      for (const c of shadow2.children) {
        if (sel === "*" || c.matches(sel)) out.push(c);
        out.push(...c.querySelectorAll(sel));
      }
      return out;
    },
  };
  host2.shadowRoot = shadow2;

  const deepButton = makeElement("button", {
    id: "deep",
    text: "Deep Save",
    rootNode: shadow2,
  });
  const secretInput = makeElement("input", {
    id: "pw",
    type: "password",
    value: "top-secret-password",
    attrs: { "aria-label": "Vault passphrase" },
    rootNode: shadow2,
  });
  secretInput.previousElementSibling = deepButton;
  shadow2.children.push(deepButton, secretInput);

  doc.elementsFromPoint = () => [host1];
  doc.contains = (el) => el === body || el === host1;
  doc.querySelectorAll = (sel: string) => {
    const out: SyntheticNode[] = [];
    if (sel === "*" || body.matches(sel)) out.push(body);
    out.push(...body.querySelectorAll(sel));
    return out;
  };

  const sandbox: Record<string, unknown> = {
    document: doc,
    location: { href: "https://shadow.example.test/" },
    window: {
      innerWidth: 1280,
      innerHeight: 720,
      getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
    },
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);

  const atPoint = vm.runInContext(ELEMENT_AT_POINT_SCRIPT(40, 40), ctx) as {
    ref: string;
    tag: string;
    role?: string;
    name?: string;
    selector: string;
  };
  assert.equal(atPoint.tag, "button");
  assert.equal(atPoint.role, "button");
  assert.equal(atPoint.name, "Deep Save");
  assert.equal(atPoint.selector, "#host1 >>> #host2 >>> #deep");

  const snap = vm.runInContext(SNAPSHOT_SCRIPT(50, false), ctx) as {
    elements: Array<{ tag: string; selector: string; value?: string; name?: string }>;
  };
  const snapButton = snap.elements.find((item) => item.selector === "#host1 >>> #host2 >>> #deep");
  assert.ok(snapButton, "expected nested open shadow-root button in snapshot");
  assert.equal(snapButton.name, "Deep Save");
  const snapPassword = snap.elements.find((item) => item.selector === "#host1 >>> #host2 >>> #pw");
  assert.ok(snapPassword, "expected nested open shadow-root password input in snapshot");
  assert.equal(snapPassword.value, "[REDACTED]");
});

test("attachEmbeddedBrowserWindowOpenHandler preserves POST popups in-place with CRLF-sanitized headers and blocks unsafe schemes", async () => {
  openExternalCalls.length = 0;
  let windowOpenHandler:
    | ((details: {
        url: string;
        disposition: string;
        postBody?: {
          contentType: string;
          boundary?: string;
          data: Array<{ type: "rawData"; bytes: Buffer }>;
        };
      }) => { action: string })
    | undefined;
  const loadCalls: Array<{ url: string; options?: unknown }> = [];
  const hostMessages: Array<{ channel: string; payload: unknown }> = [];

  const fakeGuest = {
    id: 42,
    on: () => undefined,
    setWindowOpenHandler: (handler: typeof windowOpenHandler) => {
      windowOpenHandler = handler;
    },
    loadURL: async (url: string, options?: unknown) => {
      loadCalls.push({ url, options });
    },
  };
  const fakeHost = {
    send: (channel: string, payload: unknown) => {
      hostMessages.push({ channel, payload });
    },
  };

  attachEmbeddedBrowserWindowOpenHandler({
    guestWebContents: fakeGuest as never,
    hostWebContents: fakeHost as never,
    logger: { warn: () => undefined },
  });
  assert.ok(windowOpenHandler, "expected setWindowOpenHandler to be registered");

  const payloadBytes = Buffer.from("SAMLResponse=abc123");
  const postRes = windowOpenHandler({
    url: "https://sso.example.test/acs",
    disposition: "new-window",
    postBody: {
      contentType: "multipart/form-data\r\nX-Injected: evil",
      boundary: "----OrvletBoundary\r\nBad",
      data: [{ type: "rawData", bytes: payloadBytes }],
    },
  });
  assert.deepEqual(postRes, { action: "deny" });
  assert.equal(hostMessages.length, 0, "POST popup must not degrade into GET OpenBrowserUrl");
  assert.equal(openExternalCalls.length, 0);
  assert.equal(loadCalls.length, 1);
  assert.equal(loadCalls[0]?.url, "https://sso.example.test/acs");
  assert.deepEqual(loadCalls[0]?.options, {
    postData: [{ type: "rawData", bytes: payloadBytes }],
    extraHeaders: "content-type: multipart/form-data X-Injected: evil; boundary=----OrvletBoundary Bad",
  });

  // Disallowed scheme with postBody must still be refused without calling loadURL.
  const blockedRes = windowOpenHandler({
    url: "javascript:alert(1)",
    disposition: "new-window",
    postBody: {
      contentType: "application/x-www-form-urlencoded",
      data: [{ type: "rawData", bytes: Buffer.from("a=1") }],
    },
  });
  assert.deepEqual(blockedRes, { action: "deny" });
  assert.equal(loadCalls.length, 1);
  assert.equal(hostMessages.length, 0);

  // Ordinary GET popup keeps existing OpenBrowserUrl routing.
  const getRes = windowOpenHandler({
    url: "https://docs.example.test/guide",
    disposition: "foreground-tab",
  });
  assert.deepEqual(getRes, { action: "deny" });
  assert.equal(hostMessages.length, 1);
  assert.equal(hostMessages[0]?.channel, PlatformChannels.OpenBrowserUrl);

  const plainOptions = buildEmbeddedBrowserPostLoadOptions({
    contentType: "application/x-www-form-urlencoded",
    data: [{ type: "rawData", bytes: Buffer.from("x=1") }],
  });
  assert.equal(plainOptions.extraHeaders, "content-type: application/x-www-form-urlencoded");
});

test("extractBoundedPageElementContext reads React fibers and shadow-host attributes safely without leaking objects", () => {
  const reactEl = {
    "__reactFiber$abc123": {
      type: "button",
      return: {
        type: { displayName: "CheckoutButton\r\nInjected" },
        _debugSource: { fileName: "src/CheckoutButton.tsx", lineNumber: 42, columnNumber: 7 },
        return: null,
      },
    },
  };
  const fromFiber = extractBoundedPageElementContext(reactEl);
  assert.deepEqual(fromFiber, {
    componentName: "CheckoutButton Injected",
    filePath: "src/CheckoutButton.tsx",
    line: 42,
    column: 7,
    framework: "react",
  });

  const shadowHost = {
    getAttribute: (name: string) =>
      name === "data-orvlet-component"
        ? JSON.stringify({ name: "ShadowPanel", filePath: "src/ShadowPanel.tsx", line: 9 })
        : null,
    parentElement: null,
    getRootNode: () => null,
  };
  const shadowInner = {
    getAttribute: () => null,
    parentElement: null,
    getRootNode: () => ({ nodeType: 11, host: shadowHost }),
  };
  assert.deepEqual(extractBoundedPageElementContext(shadowInner), {
    componentName: "ShadowPanel",
    filePath: "src/ShadowPanel.tsx",
    line: 9,
  });

  assert.equal(sanitizePageWorldElementContext({ line: -5, componentName: "   " }), null);
  assert.equal(
    extractBoundedPageElementContext({
      get getAttribute() {
        throw new Error("hostile getter");
      },
    }),
    null,
  );
});

test("Guest focus requires both a selected pane and an owner visible to the user", () => {
  const normal = { isDestroyed: () => false, isVisible: () => true };
  assert.equal(isGuestVisibleToUser(true, normal), true);
  assert.equal(isGuestVisibleToUser(false, normal), false);
  assert.equal(isGuestVisibleToUser(true, undefined), true);
  assert.equal(isGuestVisibleToUser(true, null), false);
  assert.equal(isGuestVisibleToUser(true, { ...normal, isMinimized: () => true }), false);
  assert.equal(isGuestVisibleToUser(true, { ...normal, isVisible: () => false }), false);
  assert.equal(isGuestVisibleToUser(true, { ...normal, getOpacity: () => 0 }), false);
  assert.equal(isGuestVisibleToUser(true, { isDestroyed: () => true, isVisible: () => assert.fail() }), false);
});

test("BrowserGuestFocusEmulationController holds focus emulation across overlapping hidden commands and skips visible tabs", async () => {
  const calls: boolean[] = [];
  const send = async (
    _method: "Emulation.setFocusEmulationEnabled",
    params: { enabled: boolean },
  ) => {
    calls.push(params.enabled);
  };

  const controller = new BrowserGuestFocusEmulationController();
  const visibleLease = await controller.acquire(send, { visibleToUser: true });
  assert.deepEqual(calls, []);
  await visibleLease.release();
  assert.deepEqual(calls, []);

  const first = await controller.acquire(send, { visibleToUser: false });
  const second = await controller.acquire(send, { visibleToUser: false });
  assert.deepEqual(calls, [true]);
  assert.equal(controller.isFocusEmulated, true);
  assert.equal(controller.activeHoldCount, 2);

  await first.release();
  await first.release(); // idempotent
  assert.deepEqual(calls, [true]);
  assert.equal(controller.isFocusEmulated, true);

  await second.release();
  assert.deepEqual(calls, [true, false]);
  assert.equal(controller.isFocusEmulated, false);
});

test("dispatchClickAt routes cross-site iframe clicks to the child frame CDP sessionId", async () => {
  const sent: Array<{ method: string; params: unknown; sessionId?: string }> = [];
  const view = {
    webContents: {} as never,
    cdp: {
      send: async (method: string, params?: unknown, sessionId?: string) => {
        sent.push({ method, params, sessionId });
        return {};
      },
    },
  };

  await dispatchClickAt(view, { cx: 35, cy: 48 }, "left", false, 0, "oopif-session-9");
  assert.equal(sent.length, 3);
  assert.deepEqual(
    sent.map((entry) => [entry.method, (entry.params as { type: string }).type, entry.sessionId]),
    [
      ["Input.dispatchMouseEvent", "mouseMoved", "oopif-session-9"],
      ["Input.dispatchMouseEvent", "mousePressed", "oopif-session-9"],
      ["Input.dispatchMouseEvent", "mouseReleased", "oopif-session-9"],
    ],
  );
});

type GuestListener = (...args: unknown[]) => void;

class FakeGuest {
  attached = false;
  readonly cdpCalls: Array<{ method: string; params: unknown }> = [];
  readonly listeners = new Map<string, GuestListener[]>();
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
    sendCommand: async (method: string, params?: unknown) => {
      this.cdpCalls.push({ method, params });
      return {};
    },
    on: () => undefined,
    removeListener: () => undefined,
  };
  readonly navigationHistory = {
    canGoBack: () => false,
    canGoForward: () => false,
    goBack: () => undefined,
    goForward: () => undefined,
    getAllEntries: () => [],
    getActiveIndex: () => 0,
    restore: async () => undefined,
  };
  constructor(readonly id: number) {
    guests.set(id, this);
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
  async loadURL() {}
  getURL() {
    return "https://app.example.test/";
  }
  getTitle() {
    return "App";
  }
  reload() {}
  stop() {}
  close() {}
  async capturePage() {
    return { toPNG: () => Buffer.alloc(0) };
  }
  async executeJavaScript() {
    return { scrollX: 0, scrollY: 0, innerWidth: 1280, innerHeight: 720 };
  }
  on(event: string, listener: GuestListener) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
  }
  once() {}
  removeListener(event: string, listener: GuestListener) {
    this.listeners.set(
      event,
      (this.listeners.get(event) ?? []).filter((entry) => entry !== listener),
    );
  }
}

test("BrowserGuestManager pauses relayed agent Input.* while human element picking is active and rejects cross-window spoofing", async () => {
  assert.equal(isBrowserAgentInputCdpMethod("Input.dispatchMouseEvent"), true);
  assert.equal(isBrowserAgentInputCdpMethod("Input.insertText"), true);
  assert.equal(isBrowserAgentInputCdpMethod("Page.captureScreenshot"), false);

  const guest = new FakeGuest(9101);
  const ctx = {
    requestId: "req-1",
    browserId: "iab:pick-test",
    browserGeneration: 1,
    windowId: 19,
    workspaceKey: "ws:pick",
    sessionId: "sess:pick",
    turnId: "turn:1",
    clientMode: "desktop-continuous" as const,
  };
  let manager: InstanceType<typeof BrowserGuestManager>;
  manager = new BrowserGuestManager(
    undefined,
    1_000,
    undefined,
    (tabId) =>
      queueMicrotask(() => {
        manager.attachGuest(tabId, guest.id, { ...ctx, active: true });
      }),
    undefined,
    undefined,
    undefined,
    undefined,
    {},
    () => ({ isDestroyed: () => false, isVisible: () => false }),
    50,
  );

  try {
    const created = await manager.execute(ctx, { method: "newTab" });
    assert.equal(created.ok, true, JSON.stringify(created));
    const readyTabId = created.tab!.tabId;

    // Another window cannot enable picking on window 19's tab.
    assert.throws(
      () => manager.setHumanPickingFromRenderer(readyTabId, true, 999),
      /unavailable for picking state update/u,
    );

    // Owning window enables picking -> agent Input.* click is paused before reaching CDP.
    manager.setHumanPickingFromRenderer(readyTabId, true, 19);
    guest.cdpCalls.length = 0;

    const blockedClick = await manager.execute(
      { ...ctx, requestId: "req-click-blocked" },
      { method: "click", tabId: readyTabId, x: 50, y: 50 },
    );
    assert.equal(blockedClick.ok, false);
    assert.equal(blockedClick.error?.message, BROWSER_HUMAN_PICKING_PAUSED_MESSAGE);
    assert.equal(
      guest.cdpCalls.some((call) => call.method.startsWith("Input.")),
      false,
      "no Input.* CDP event may reach the guest while human picking is active",
    );

    // Read-only state queries remain allowed while picking is active.
    const stateWhilePicking = await manager.execute(
      { ...ctx, requestId: "req-state" },
      { method: "getState", tabId: readyTabId },
    );
    assert.equal(stateWhilePicking.ok, true);

    // Ending human picking resumes normal agent Input.* dispatch.
    manager.setHumanPickingFromRenderer(readyTabId, false, 19);
    const allowedClick = await manager.execute(
      { ...ctx, requestId: "req-click-ok" },
      { method: "click", tabId: readyTabId, x: 50, y: 50 },
    );
    assert.equal(allowedClick.ok, true);
    assert.equal(
      guest.cdpCalls.some((call) => call.method === "Input.dispatchMouseEvent"),
      true,
    );
    const trace = guest.cdpCalls.filter(call =>
      call.method === "Emulation.setFocusEmulationEnabled" || call.method.startsWith("Input."),
    );
    assert.deepEqual(trace[0]?.params, { enabled: true });
    assert.deepEqual(trace.at(-1)?.params, { enabled: false });
    assert.equal(trace.filter(c => c.method === "Emulation.setFocusEmulationEnabled").length, 2);
  } finally {
    manager.disposeAll();
  }
});
