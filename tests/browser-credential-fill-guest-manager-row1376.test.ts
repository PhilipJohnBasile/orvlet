// Row 1376 (specs/browser-credential-fill-v153-row1376.md), through the real BrowserGuestManager with
// fake guests: agent script that ran on the sign-in site refuses a credential fill, and the pause after
// a fill covers every tab of the same storage profile, not only the filled tab. These close the leak a
// verifier showed in the real app: a listener planted by the agent's evaluate copied the value into
// localStorage, and a second same-origin tab read it while the first tab was paused.
// Run with: pnpm exec tsx --test --experimental-test-module-mocks tests/browser-credential-fill-guest-manager-row1376.test.ts
import assert from "node:assert/strict";
import { mock, test } from "node:test";

const SECRET = "synthetic-Secret-9c1e!";
const guests = new Map<number, FakeGuest>();
type Listener = (...args: unknown[]) => void;

class FakeGuest {
  attached = false;
  url = "https://login.example.test/sign-in";
  readonly filledValues: string[] = [];
  readonly listeners = new Map<string, Listener[]>();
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
    sendCommand: async (method: string, params?: Record<string, unknown>) => {
      if (!this.attached) throw new Error("debugger is not attached");
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main", loaderId: "loader-1" } } };
      if (method === "Runtime.evaluate") {
        const expression = String(params?.expression ?? "");
        if (expression.endsWith(", false)")) return { result: { value: { ok: true, label: "Password" } } };
        if (expression.endsWith(", true)")) return { result: { objectId: "field-1", subtype: "node" } };
        return { result: { type: "string", value: "page text" } };
      }
      if (method === "Runtime.callFunctionOn") {
        const args = params?.arguments as Array<{ value?: unknown }> | undefined;
        if (String(params?.functionDeclaration ?? "").includes("dispatchEvent")) {
          this.filledValues.push(String(args?.[0]?.value ?? ""));
        }
        return { result: { value: true } };
      }
      return {};
    },
    on: () => {},
    removeListener: () => {},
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

  constructor(
    readonly id: number,
    readonly session: object,
  ) {
    guests.set(id, this);
  }
  on(event: string, listener: Listener) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
  }
  removeListener(event: string, listener: Listener) {
    this.listeners.set(event, (this.listeners.get(event) ?? []).filter((candidate) => candidate !== listener));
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
    return this.url;
  }
  getTitle() {
    return "Sign in";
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
  namedExports: { webContents: { fromId: (id: number) => guests.get(id) } },
});

const { BrowserGuestManager } = await import("../packages/desktop/src/main/browserView/browserGuestManager.js");
const { AGENT_SCRIPT_REACHED_MESSAGE } = await import("../packages/desktop/src/main/browserView/browserCredentialFill.js");

/** A fake Electron session: tabs that share one share a storage profile. */
const newProfile = () => ({ on() {}, removeListener() {} });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const context = {
  requestId: "req-new",
  windowId: 3,
  browserId: "iab:test",
  browserGeneration: 1,
  workspaceKey: "/work/app",
  sessionId: "session-fill",
  clientMode: "desktop-continuous" as const,
};

/** A manager whose next new tabs attach to the given guests, in order, with a recording presenter. */
function harness(order: FakeGuest[]) {
  const queue = [...order];
  const prompts: Array<{ requestId: string; tabId: string }> = [];
  let manager: InstanceType<typeof BrowserGuestManager>;
  manager = new BrowserGuestManager(
    undefined,
    1_000,
    undefined,
    (tabId: string) => {
      const guest = queue.shift();
      if (!guest) return;
      setTimeout(() => {
        manager.attachGuest(tabId, guest.id, {
          windowId: 3,
          workspaceKey: "/work/app",
          sessionId: "session-fill",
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
  manager.setCredentialFillPresenter({
    showRequest: (_windowId, prompt) => {
      prompts.push({ requestId: prompt.requestId, tabId: prompt.tabId });
      return true;
    },
    closeRequest: () => {},
    showGuard: () => {},
  });
  let step = 0;
  const run = (command: Record<string, unknown>) =>
    manager.execute({ ...context, requestId: `req-${(step += 1)}` }, command as never);
  const newTab = async () => {
    const created = await run({ method: "newTab" });
    assert.equal(created.ok, true, JSON.stringify(created));
    await flush();
    return created.tab?.tabId ?? "";
  };
  return { manager, prompts, run, newTab, queue };
}

async function waitForPrompt(prompts: Array<{ requestId: string }>) {
  for (let index = 0; index < 50 && prompts.length === 0; index += 1) await flush();
  assert.equal(prompts.length, 1, "the masked prompt was shown");
  return prompts[0]!.requestId;
}

test("agent script on the sign-in site, in this tab or another tab of the profile, refuses the fill", async () => {
  for (const where of ["same-tab", "other-tab", "frame-locator"] as const) {
    const profile = newProfile();
    const target = new FakeGuest(where === "same-tab" ? 401 : where === "other-tab" ? 402 : 403, profile);
    const other = new FakeGuest(target.id + 10, profile);
    const { manager, prompts, run, newTab } = harness([target, other]);
    try {
      const tabId = await newTab();
      const otherTabId = await newTab();
      if (where === "same-tab") {
        await run({ method: "playwright", tabId, action: { name: "evaluate", expression: "1", expressionKind: "string" } });
      } else if (where === "other-tab") {
        await run({ method: "evaluate", tabId: otherTabId, expression: "localStorage.length" });
      } else {
        other.url = "https://elsewhere.example.test/";
        await run({
          method: "playwright",
          tabId: otherTabId,
          action: { name: "locator", selector: "iframe >> internal:control=enter-frame >> body", operation: "evaluate", expression: "(el) => el.id", expressionKind: "function" },
        });
      }
      const result = await run({ method: "requestCredentialFill", tabId, selector: "#password" });
      assert.equal(result.ok, false, where);
      assert.equal(result.error?.code, "credential_fill_refused", where);
      assert.equal(result.error?.message, AGENT_SCRIPT_REACHED_MESSAGE, where);
      assert.equal(prompts.length, 0, `${where}: no prompt is shown`);
      assert.deepEqual(target.filledValues, [], `${where}: nothing filled`);
    } finally {
      manager.disposeAll();
    }
  }
});

test("agent script that runs while the prompt is open refuses the fill at submit, before the page sees the value", async () => {
  const profile = newProfile();
  const target = new FakeGuest(421, profile);
  const other = new FakeGuest(422, profile);
  const { manager, prompts, run, newTab } = harness([target, other]);
  try {
    const tabId = await newTab();
    const otherTabId = await newTab();
    const pending = run({ method: "requestCredentialFill", tabId, selector: "#password" });
    const requestId = await waitForPrompt(prompts);
    await run({ method: "evaluate", tabId: otherTabId, expression: "window.name" });
    assert.deepEqual(
      await manager.submitCredentialFillFromRenderer({ windowId: 3, requestId, value: SECRET }),
      { filled: false },
    );
    const result = await pending;
    assert.equal(result.error?.message, AGENT_SCRIPT_REACHED_MESSAGE);
    assert.deepEqual(target.filledValues, []);
  } finally {
    manager.disposeAll();
  }
});

test("script on another site of the profile, or on this site in another profile, does not refuse the fill", async () => {
  const profile = newProfile();
  const target = new FakeGuest(431, profile);
  const otherSite = new FakeGuest(432, profile);
  otherSite.url = "https://search.example.test/";
  const otherProfile = new FakeGuest(433, newProfile());
  const { manager, prompts, run, newTab } = harness([target, otherSite, otherProfile]);
  try {
    const tabId = await newTab();
    const otherSiteTab = await newTab();
    const otherProfileTab = await newTab();
    await run({ method: "evaluate", tabId: otherSiteTab, expression: "document.title" });
    await run({ method: "evaluate", tabId: otherProfileTab, expression: "document.title" });
    const pending = run({ method: "requestCredentialFill", tabId, selector: "#password" });
    const requestId = await waitForPrompt(prompts);
    assert.deepEqual(await manager.submitCredentialFillFromRenderer({ windowId: 3, requestId, value: SECRET }), { filled: true });
    const result = await pending;
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(target.filledValues, [SECRET]);
    assert.doesNotMatch(JSON.stringify(result), /synthetic-Secret/u);
  } finally {
    manager.disposeAll();
  }
});

test("while paused, every tab of the same profile is paused and only shows its origin; another profile is not", async () => {
  const profile = newProfile();
  const target = new FakeGuest(441, profile);
  const sameProfile = new FakeGuest(442, profile);
  sameProfile.url = "https://login.example.test/home?token=abc";
  const otherProfile = new FakeGuest(443, newProfile());
  const { manager, prompts, run, newTab, queue } = harness([target, sameProfile, otherProfile]);
  try {
    const tabId = await newTab();
    const sameProfileTab = await newTab();
    const otherProfileTab = await newTab();
    const pending = run({ method: "requestCredentialFill", tabId, selector: "#password" });
    const requestId = await waitForPrompt(prompts);
    assert.deepEqual(await manager.submitCredentialFillFromRenderer({ windowId: 3, requestId, value: SECRET }), { filled: true });
    await pending;
    for (const command of [
      { method: "evaluate", tabId: sameProfileTab, expression: "localStorage.getItem('copy')" },
      { method: "navigate", tabId: sameProfileTab, url: "https://login.example.test/home" },
      { method: "screenshot", tabId: sameProfileTab },
      { method: "playwright", tabId: sameProfileTab, action: { name: "domSnapshot" } },
    ]) {
      const result = await run(command);
      assert.equal(result.error?.code, "browser_access_paused", `${command.method} on a same-profile tab`);
    }
    // A tab opened while paused shares the profile and is paused too.
    queue.push(new FakeGuest(444, profile));
    const freshTab = await newTab();
    const freshRead = await run({ method: "evaluate", tabId: freshTab, expression: "localStorage.length" });
    assert.equal(freshRead.error?.code, "browser_access_paused", "a tab opened while paused is paused");
    const list = await run({ method: "list" });
    const summary = list.tabs?.find((entry) => entry.tabId === sameProfileTab);
    assert.equal(summary?.url, "https://login.example.test", "a same-profile tab summary shows only its origin");
    const elsewhere = await run({ method: "evaluate", tabId: otherProfileTab, expression: "document.title" });
    assert.notEqual(elsewhere.error?.code, "browser_access_paused", "another storage profile is not paused");
  } finally {
    manager.disposeAll();
  }
});
