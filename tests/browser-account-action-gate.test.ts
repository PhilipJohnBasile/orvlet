// Run with: pnpm exec tsx --test tests/browser-account-action-gate.test.ts
// specs/browser-account-actions-v153-row-1374.md: the Main-side check of browser account steps. The
// real classifier page script runs in a DOM (jsdom) through the same ControlledView interface the
// executor uses; the gate issues one-use challenges and refuses an approval when anything changed.
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import type { BrowserCommand } from "../packages/shared/src/browser-use/commands.ts";
import {
  checkBrowserAccountAction,
  type BrowserAccountActionContext,
} from "../packages/desktop/src/main/browserView/browserAccountActionGate.ts";
import { BrowserAccountActionGate } from "../packages/shared/src/browser-use/account-action-gate.ts";
import { accountActionTargetSpec, keyStepOf } from "../packages/shared/src/browser-use/account-action-classifier.ts";
import type { ControlledView } from "../packages/desktop/src/main/browserView/browserCommandTypes.ts";

const SIGN_IN = `
  <form id="login" action="/session">
    <label for="user">Email</label><input id="user" name="username" type="email">
    <input id="pw" type="password" aria-label="Password">
    <a id="forgot" href="/forgot">Forgot password?</a>
    <button id="go" type="submit"><span id="go-label">Sign in</span></button>
  </form>
  <form id="search"><input id="q" name="q"><button id="find">Search</button></form>`;

const CHANGE_PASSWORD = `
  <form id="change" action="/account/password">
    <input id="current" autocomplete="current-password" type="text" placeholder="Current password">
    <input id="next" autocomplete="new-password" type="text" placeholder="New password">
    <input id="signout" type="checkbox"> <button id="save">Change password</button>
  </form>`;

interface Page {
  dom: JSDOM;
  view: ControlledView;
  setLoader(id: string): void;
  focus(id: string): void;
  byId(id: string): Element;
}

function page(html: string, refs: Record<string, string> = {}, url = "https://accounts.example.test/login"): Page {
  const dom = new JSDOM(`<!doctype html><body>${html}</body>`, { url, runScripts: "outside-only", pretendToBeVisual: true });
  const window = dom.window;
  // jsdom has no layout: elements are visible unless they carry data-hidden or display:none.
  window.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    const hidden = this.hasAttribute("data-hidden");
    return { x: 0, y: 0, top: 0, left: 0, right: hidden ? 0 : 100, bottom: hidden ? 0 : 20, width: hidden ? 0 : 100, height: hidden ? 0 : 20, toJSON() {} } as DOMRect;
  };
  const points = new Map<string, Element>();
  window.document.elementFromPoint = (x: number, y: number) => points.get(`${x},${y}`) ?? null;
  const map = new window.Map<string, Element>();
  for (const [ref, id] of Object.entries(refs)) map.set(ref, window.document.getElementById(id)!);
  (window as unknown as { __orvletRefs: Map<string, Element> }).__orvletRefs = map;
  let loaderId = "loader-1";
  const view: ControlledView = {
    webContents: {
      loadURL: async () => undefined,
      getURL: () => window.location.href,
      getTitle: () => "",
      canGoBack: () => false,
      canGoForward: () => false,
      goBack: () => undefined,
      goForward: () => undefined,
      reload: () => undefined,
      executeJavaScript: async (script: string) => window.eval(script),
    },
    cdp: {
      send: async (method: string) => {
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main", loaderId } } };
        throw new Error(`unexpected ${method}`);
      },
    },
  };
  const p: Page = {
    dom,
    view,
    setLoader: (id) => {
      loaderId = id;
    },
    focus: (id) => (window.document.getElementById(id) as HTMLElement).focus(),
    byId: (id) => window.document.getElementById(id)!,
  };
  (p as unknown as { points: typeof points }).points = points;
  return p;
}

function context(gate: BrowserAccountActionGate, overrides: Partial<BrowserAccountActionContext["scope"]> = {}, approval?: string): BrowserAccountActionContext {
  return {
    gate,
    scope: { sessionId: "task-1", browserId: "iab:1", browserGeneration: 7, tabId: "tab-1", ...overrides },
    ...(approval ? { approval: { challengeId: approval } } : {}),
  };
}

async function held(p: Page, command: BrowserCommand, gate = new BrowserAccountActionGate()) {
  return checkBrowserAccountAction(p.view, command, context(gate));
}

test("typing into a password field, submitting its form and page scripts are held; ordinary steps are not", async () => {
  const p = page(SIGN_IN, { e1: "user", e2: "pw", e3: "go", e4: "forgot", e5: "q", e6: "find" });
  const typed = await held(p, { method: "type", ref: "e2", text: "hunter2" });
  assert.equal(typed?.error?.code, "account_action_requires_user");
  assert.deepEqual(
    { kind: typed?.accountAction?.kind, step: typed?.accountAction?.step, target: typed?.accountAction?.target, origin: typed?.accountAction?.origin },
    { kind: "password-field", step: "type into", target: "Password", origin: "https://accounts.example.test" },
  );
  assert.ok(!JSON.stringify(typed).includes("hunter2"), "the typed text never appears in the challenge");
  assert.equal(await held(p, { method: "type", ref: "e1", text: "user@example.test" }), undefined, "the email field is not held");

  const submit = await held(p, { method: "click", ref: "e3" });
  assert.equal(submit?.accountAction?.kind, "account-form-submit");
  assert.equal(submit?.accountAction?.target, "Sign in");
  // A click on the button's inner text is the button.
  (p as unknown as { points: Map<string, Element> }).points.set("10,20", p.byId("go-label"));
  assert.equal((await held(p, { method: "click", x: 10, y: 20 }))?.accountAction?.kind, "account-form-submit");
  assert.equal(await held(p, { method: "click", ref: "e1" }), undefined, "clicking into a field only focuses it");
  assert.equal(await held(p, { method: "click", ref: "e4" }), undefined, "a plain link is not a submit");

  p.focus("user");
  assert.equal((await held(p, { method: "press", key: "Enter" }))?.accountAction?.step, "press Enter in");
  assert.equal((await held(p, { method: "cuaKeypress", keys: ["Return"] }))?.accountAction?.kind, "account-form-submit");
  p.focus("pw");
  assert.equal((await held(p, { method: "press", key: "a" }))?.accountAction?.kind, "password-field");
  assert.equal((await held(p, { method: "type", text: "x" }))?.accountAction?.kind, "password-field", "typing without a ref uses the focused field");
  assert.equal(await held(p, { method: "press", key: "Tab" }), undefined, "Tab only moves focus");

  const script = await held(p, { method: "evaluate", expression: "document.title" });
  assert.equal(script?.accountAction?.kind, "page-script-on-account-page");
  assert.equal(
    (await held(p, { method: "playwright", action: { name: "evaluate", expression: "1", expressionKind: "string" } }))?.accountAction?.kind,
    "page-script-on-account-page",
  );

  // The search form on the same page is ordinary: typing and its Enter are not held.
  assert.equal(await held(p, { method: "type", ref: "e5", text: "shoes" }), undefined);
  p.focus("q");
  assert.equal(await held(p, { method: "press", key: "Enter" }), undefined);
  assert.equal(await held(p, { method: "click", ref: "e6" }), undefined);
  for (const command of [
    { method: "scroll", y: 200 },
    { method: "hover", ref: "e3" },
    { method: "snapshot" },
    { method: "navigate", url: "https://example.test/" },
  ] as BrowserCommand[]) {
    assert.equal(await held(p, command), undefined, command.method);
  }
});

test("password changes, verification codes and cards are held; a page without them is not", async () => {
  const change = page(CHANGE_PASSWORD, { n: "next", s: "signout", b: "save" });
  assert.equal((await held(change, { method: "type", ref: "n", text: "new secret" }))?.accountAction?.target, "New password");
  assert.equal((await held(change, { method: "check", ref: "s" }))?.accountAction?.kind, "account-form-submit");
  assert.equal((await held(change, { method: "click", ref: "b" }))?.accountAction?.target, "Change password");

  const code = page(`<form><input id="otp" autocomplete="one-time-code" aria-label="Code"><button>Verify</button></form>`, { o: "otp" });
  assert.equal((await held(code, { method: "type", ref: "o", text: "123456" }))?.accountAction?.kind, "verification-code-field");
  const card = page(`<form><input id="cc" autocomplete="cc-number" aria-label="Card number"></form>`, { c: "cc" });
  assert.equal((await held(card, { method: "type", ref: "c", text: "4111" }))?.accountAction?.kind, "payment-card-field");

  const plain = page(`<p>News</p><input id="n" name="newsletter"><button id="b">Subscribe</button>`, { n: "n", b: "b" });
  assert.equal(await held(plain, { method: "type", ref: "n", text: "a@example.test" }), undefined);
  assert.equal(await held(plain, { method: "click", ref: "b" }), undefined);
  assert.equal(await held(plain, { method: "evaluate", expression: "1" }), undefined, "no sensitive field, no hold for scripts");
});

test("without a form, a button on a page that shows a password field is a submit; a hidden field only holds scripts", async () => {
  const spa = page(`<div><input id="spw" type="password"><div role="button" id="next">Continue</div></div>`, { b: "next" });
  assert.equal((await held(spa, { method: "click", ref: "b" }))?.accountAction?.kind, "account-form-submit");
  spa.byId("spw").setAttribute("data-hidden", "");
  assert.equal(await held(spa, { method: "click", ref: "b" }), undefined, "a hidden field does not hold buttons");
  assert.equal((await held(spa, { method: "evaluate", expression: "1" }))?.accountAction?.kind, "page-script-on-account-page");
});

test("an approval runs the exact step once; anything that changed refuses it", async () => {
  let now = 1_000;
  const gate = new BrowserAccountActionGate({ now: () => now, ttlMs: 60_000 });
  const p = page(SIGN_IN, { e2: "pw", e3: "go" });
  const command: BrowserCommand = { method: "type", ref: "e2", text: "hunter2" };
  const ask = async () => (await checkBrowserAccountAction(p.view, command, context(gate)))!.accountAction!.challengeId;

  const id = await ask();
  assert.equal(gate.size, 1);
  assert.equal(await checkBrowserAccountAction(p.view, command, context(gate, {}, id)), undefined, "allowed: it runs");
  assert.equal(gate.size, 0, "the challenge is spent");
  assert.equal((await checkBrowserAccountAction(p.view, command, context(gate, {}, id)))?.error?.code, "account_action_stale", "never twice");
  assert.equal((await checkBrowserAccountAction(p.view, command, context(gate, {}, "forged-challenge-id-000")))?.error?.code, "account_action_stale");

  const refused = async (label: string, change: () => void | Promise<void>, again: BrowserCommand = command, scope: Partial<BrowserAccountActionContext["scope"]> = {}) => {
    const challengeId = await ask();
    await change();
    const result = await checkBrowserAccountAction(p.view, again, context(gate, scope, challengeId));
    assert.equal(result?.error?.code, "account_action_stale", label);
    assert.match(result?.error?.message ?? "", /page changed after you approved/u);
  };
  await refused("another text", () => undefined, { method: "type", ref: "e2", text: "other" });
  await refused("another task", () => undefined, command, { sessionId: "task-2" });
  await refused("another browser generation", () => undefined, command, { browserGeneration: 8 });
  await refused("another tab", () => undefined, command, { tabId: "tab-2" });
  await refused("another target", () => p.byId("pw").setAttribute("name", "renamed"));
  await refused("another URL", () => p.dom.window.history.pushState({}, "", "/login/step-2"));
  await refused("another document", () => p.setLoader("loader-2"));
  await refused("expired", () => {
    now += 60_001;
  });
});

test("where nobody can approve (no owner context), an account step is refused without a challenge", async () => {
  const p = page(SIGN_IN, { e2: "pw" });
  const result = await checkBrowserAccountAction(p.view, { method: "type", ref: "e2", text: "x" }, undefined);
  assert.equal(result?.error?.code, "account_action_requires_user");
  assert.equal(result?.accountAction, undefined);
  assert.match(result?.error?.message ?? "", /Recordings cannot act on password/u);
});

test("a page that cannot be checked does not run the step (fail closed)", async () => {
  const p = page(SIGN_IN, { e2: "pw" });
  p.view.webContents.executeJavaScript = async () => {
    throw new Error("Execution context was destroyed");
  };
  const result = await held(p, { method: "type", ref: "e2", text: "x" });
  assert.equal(result?.error?.code, "execution_error");
  assert.match(result?.error?.message ?? "", /could not check whether this is an account step/u);
});

test("which commands are checked: keys, locators and drops", () => {
  assert.equal(keyStepOf(["Enter"]), "submit");
  assert.equal(keyStepOf(["Shift+Tab"]), undefined);
  assert.equal(keyStepOf(["Meta", "v"]), "edit-key");
  assert.deepEqual(
    accountActionTargetSpec({ method: "playwright", action: { name: "locator", selector: "#pw", operation: "fill", value: "x" } }),
    { by: "locator", selector: "#pw", action: "text" },
  );
  assert.equal(
    accountActionTargetSpec({ method: "playwright", action: { name: "locator", selector: "#pw", operation: "innerText" } }),
    undefined,
    "reads are not checked",
  );
  assert.deepEqual(accountActionTargetSpec({ method: "cuaDrag", path: [{ x: 1, y: 1 }, { x: 5, y: 6 }] }), { by: "point", x: 5, y: 6, action: "drop" });
  assert.equal(accountActionTargetSpec({ method: "getState" }), undefined);
});
