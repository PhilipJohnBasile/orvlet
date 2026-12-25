// Run with: pnpm exec tsx --test tests/browser-credential-fill-v153-row1376.test.ts
// Row 1376 (specs/browser-credential-fill-v153-row1376.md): the credential fill controller, the page
// observation pause, and the page-side field resolver. A synthetic secret must never appear in any
// result, prompt or guard payload, and only a real top-level password input may receive it.
import assert from "node:assert/strict";
import test from "node:test";
import type { BrowserCommand } from "@orvlet/shared";
import {
  BrowserCredentialFillController,
  RESOLVE_CREDENTIAL_FIELD_SOURCE,
  agentScriptReach,
  allowedWhileObservationPaused,
  redactWhilePaused,
  type BrowserCredentialFillPrompt,
  type BrowserCredentialGuardState,
  type CredentialFillPagePort,
  type CredentialTargetDescription,
} from "../packages/desktop/src/main/browserView/browserCredentialFill.js";
import {
  inspectBrowserPrivatePathCell,
  inspectBrowserSiteCell,
} from "../apps/orvlet-cli/packages/core/src/permission/browser-site-cell.js";

const SECRET = "synthetic-Secret-7f3a!";
const owner = {
  browserId: "iab:one",
  browserGeneration: 1,
  tabId: "tab-a",
  sessionId: "task-a",
  workspaceKey: "local:/work",
  workspacePath: "local:/work",
};

function fakePort(overrides: Partial<CredentialFillPagePort> = {}) {
  const state = {
    url: "https://login.example.test/sign-in",
    documentId: "loader-1",
    owner: { ...owner } as typeof owner | undefined,
    target: { ok: true, label: "Password" } as CredentialTargetDescription,
    filled: [] as string[],
    cleared: 0,
  };
  const port: CredentialFillPagePort = {
    currentUrl: () => state.url,
    documentId: async () => state.documentId,
    currentOwner: () => state.owner,
    agentScriptReachedOrigin: () => false,
    describeTarget: async () => state.target,
    fill: async (_selector, value) => {
      state.filled.push(value);
      return true;
    },
    clearSensitiveState: async () => {
      state.cleared += 1;
    },
    ...overrides,
  };
  return { port, state };
}

function controllerWithPresenter() {
  const prompts: BrowserCredentialFillPrompt[] = [];
  const closed: string[] = [];
  const guards: BrowserCredentialGuardState[] = [];
  let id = 0;
  const controller = new BrowserCredentialFillController(Date.now, () => `request-${++id}`);
  controller.setPresenter({
    showRequest: (_windowId, prompt) => {
      prompts.push(prompt);
      return true;
    },
    closeRequest: (_windowId, requestId) => closed.push(requestId),
    showGuard: (_windowId, state) => guards.push(state),
  });
  return { controller, prompts, closed, guards };
}

const nextTick = () => new Promise((resolve) => setImmediate(resolve));

test("a fill asks the user, fills once, pauses observation, and never returns the value", async () => {
  const { controller, prompts, guards } = controllerWithPresenter();
  const { port, state } = fakePort();
  const pending = controller.request({ tabId: "tab-a", windowId: 7, selector: "#password", port });
  await nextTick();
  assert.equal(prompts.length, 1);
  assert.deepEqual(
    { ...prompts[0], expiresAt: undefined },
    { requestId: "request-1", tabId: "tab-a", origin: "https://login.example.test", fieldLabel: "Password", expiresAt: undefined },
  );
  // Another window cannot answer the request.
  assert.deepEqual(await controller.submit(8, { requestId: "request-1", value: SECRET }), { filled: false });
  assert.deepEqual(await controller.submit(7, { requestId: "request-1", value: SECRET }), { filled: true });
  const result = await pending;
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, { status: "filled" });
  assert.deepEqual(state.filled, [SECRET]);
  assert.equal(controller.isPaused("tab-a"), true);
  assert.deepEqual(guards.at(-1), { tabId: "tab-a", requestId: "request-1", origin: "https://login.example.test", paused: true });
  // One use only.
  assert.deepEqual(await controller.submit(7, { requestId: "request-1", value: SECRET }), { filled: false });
  for (const payload of [result, prompts, guards]) assert.doesNotMatch(JSON.stringify(payload), /synthetic-Secret/u);
});

test("insecure pages, missing or lookalike fields and busy tabs are refused with Main-written reasons", async () => {
  const { controller, prompts } = controllerWithPresenter();
  const insecure = fakePort();
  insecure.state.url = "http://login.example.test/";
  const refusedInsecure = await controller.request({ tabId: "tab-a", windowId: 7, selector: undefined, port: insecure.port });
  assert.equal(refusedInsecure.error?.code, "credential_fill_refused");
  assert.match(refusedInsecure.error?.message ?? "", /HTTPS/u);
  for (const [reason, pattern] of [
    ["not_password", /not a password field/u],
    ["ambiguous", /More than one/u],
    ["hidden", /not visible/u],
    ["unavailable", /disabled or read-only/u],
    ["not_found", /No password field/u],
  ] as const) {
    const page = fakePort();
    page.state.target = { ok: false, reason };
    const result = await controller.request({ tabId: "tab-b", windowId: 7, selector: "#x", port: page.port });
    assert.equal(result.error?.code, "credential_fill_refused");
    assert.match(result.error?.message ?? "", pattern);
  }
  assert.equal(prompts.length, 0, "no prompt is shown for a refused target");
});

test("navigation, owner changes, cancellation and tab close end the request without filling", async () => {
  for (const scenario of ["navigation", "owner", "document", "cancel", "tab-closed"] as const) {
    const { controller, closed } = controllerWithPresenter();
    const { port, state } = fakePort();
    const pending = controller.request({ tabId: "tab-a", windowId: 7, selector: undefined, port });
    await nextTick();
    if (scenario === "navigation") controller.onDocumentChanged("tab-a");
    if (scenario === "owner") {
      state.owner = { ...owner, sessionId: "task-b" };
      assert.deepEqual(await controller.submit(7, { requestId: "request-1", value: SECRET }), { filled: false });
    }
    if (scenario === "document") {
      state.documentId = "loader-2";
      assert.deepEqual(await controller.submit(7, { requestId: "request-1", value: SECRET }), { filled: false });
    }
    if (scenario === "cancel") assert.equal(controller.cancel(7, "request-1"), true);
    if (scenario === "tab-closed") controller.onTabClosed("tab-a");
    const result = await pending;
    assert.equal(result.ok, false, scenario);
    assert.equal(result.error?.code, "credential_fill_refused", scenario);
    assert.deepEqual(state.filled, [], `${scenario}: nothing filled`);
    assert.equal(controller.isPaused("tab-a"), false);
    if (scenario === "navigation" || scenario === "tab-closed") assert.deepEqual(closed, ["request-1"]);
    assert.deepEqual(await controller.submit(7, { requestId: "request-1", value: SECRET }), { filled: false });
  }
});

test("an aborted agent request and a missing renderer never leave a pending fill", async () => {
  const { controller } = controllerWithPresenter();
  const abort = new AbortController();
  const page = fakePort();
  const pending = controller.request({ tabId: "tab-a", windowId: 7, selector: undefined, port: page.port, signal: abort.signal });
  await nextTick();
  abort.abort();
  assert.match((await pending).error?.message ?? "", /cancelled/u);
  const noRenderer = new BrowserCredentialFillController();
  noRenderer.setPresenter({ showRequest: () => false, closeRequest: () => {}, showGuard: () => {} });
  const shown = await noRenderer.request({ tabId: "tab-a", windowId: 7, selector: undefined, port: fakePort().port });
  assert.match(shown.error?.message ?? "", /could not show/u);
});

test("the owner's Browser pane is revealed only once the masked prompt is open", async () => {
  const { controller } = controllerWithPresenter();
  let reveals = 0;
  const refusedPage = fakePort({ revealForUser: () => (reveals += 1) });
  refusedPage.state.target = { ok: false, reason: "not_password" };
  await controller.request({ tabId: "tab-a", windowId: 7, selector: "#x", port: refusedPage.port });
  assert.equal(reveals, 0, "a refused request reveals nothing");
  const noRenderer = new BrowserCredentialFillController();
  noRenderer.setPresenter({ showRequest: () => false, closeRequest: () => {}, showGuard: () => {} });
  await noRenderer.request({ tabId: "tab-a", windowId: 7, selector: undefined, port: fakePort({ revealForUser: () => (reveals += 1) }).port });
  assert.equal(reveals, 0, "a prompt that could not be shown reveals nothing");
  const page = fakePort({ revealForUser: () => (reveals += 1) });
  const pending = controller.request({ tabId: "tab-a", windowId: 7, selector: undefined, port: page.port });
  await nextTick();
  assert.equal(reveals, 1);
  assert.equal(controller.cancel(7, "request-1"), true);
  await pending;
});

test("only the human Resume releases the pause, after the filled value is cleared", async () => {
  const { controller, guards } = controllerWithPresenter();
  const { port, state } = fakePort();
  const pending = controller.request({ tabId: "tab-a", windowId: 7, selector: undefined, port });
  await nextTick();
  await controller.submit(7, { requestId: "request-1", value: SECRET });
  await pending;
  // A second request on a paused tab is itself paused.
  const again = await controller.request({ tabId: "tab-a", windowId: 7, selector: undefined, port });
  assert.equal(again.error?.code, "browser_access_paused");
  assert.deepEqual(await controller.resume(8, { requestId: "request-1", tabId: "tab-a", displayedOrigin: "https://login.example.test" }, port), { resumed: false });
  state.url = "https://elsewhere.example.test/";
  assert.deepEqual(await controller.resume(7, { requestId: "request-1", tabId: "tab-a", displayedOrigin: "https://login.example.test" }, port), { resumed: false });
  assert.equal(controller.isPaused("tab-a"), true, "a changed origin keeps the pause");
  state.url = "https://login.example.test/mfa";
  assert.deepEqual(await controller.resume(7, { requestId: "request-1", tabId: "tab-a", displayedOrigin: "https://login.example.test" }, port), { resumed: true });
  assert.equal(controller.isPaused("tab-a"), false);
  assert.ok(state.cleared >= 1, "password inputs and recorded logs are cleared before release");
  assert.deepEqual(guards.at(-1)?.paused, false);
});

test("closing a paused tab destroys its pause instead of releasing page access elsewhere", async () => {
  const { controller } = controllerWithPresenter();
  const { port } = fakePort();
  const pending = controller.request({ tabId: "tab-a", windowId: 7, selector: undefined, port });
  await nextTick();
  await controller.submit(7, { requestId: "request-1", value: SECRET });
  await pending;
  controller.onTabClosed("tab-a");
  assert.equal(controller.isPaused("tab-a"), false);
  assert.deepEqual(await controller.resume(7, { requestId: "request-1", tabId: "tab-a", displayedOrigin: "https://login.example.test" }, port), { resumed: false });
});

test("while paused, every command that returns page content is refused, including screenshots and accessibility snapshots", () => {
  const blocked: BrowserCommand[] = [
    { method: "evaluate", expression: "document.querySelector('input').value" },
    { method: "snapshot" },
    { method: "screenshot" },
    { method: "elementInfo", x: 1, y: 1 },
    { method: "getState" },
    { method: "navigate", url: "https://login.example.test/" },
    { method: "type", text: "x" },
    { method: "consoleMessages" },
    { method: "networkRequests" },
    { method: "responseBody", requestId: "r" },
    { method: "recordingStart" },
    { method: "playwright", action: { name: "domSnapshot" } },
    { method: "playwright", action: { name: "evaluate", expression: "1", expressionKind: "string" } },
    { method: "playwright", action: { name: "elementScreenshot", x: 1, y: 1 } },
    { method: "playwright", action: { name: "locator", selector: "input", operation: "textContent" } },
    { method: "playwright", action: { name: "locator", selector: "input", operation: "getAttribute", attribute: "value" } },
    { method: "playwright", action: { name: "locator", selector: "input", operation: "evaluate", expression: "e => e.value" } },
    { method: "playwright", action: { name: "locator", selector: "input", operation: "fill", value: "x" } },
  ] as BrowserCommand[];
  for (const command of blocked) assert.equal(allowedWhileObservationPaused(command), false, JSON.stringify(command));
  const allowed: BrowserCommand[] = [
    { method: "click", x: 10, y: 10 },
    { method: "press", key: "Enter" },
    { method: "playwright", action: { name: "locator", selector: "button[type=submit]", operation: "click" } },
    { method: "playwright", action: { name: "waitForLoadState" } },
    { method: "playwrightWaitForTimeout", timeoutMs: 1500 },
  ] as BrowserCommand[];
  for (const command of allowed) assert.equal(allowedWhileObservationPaused(command), true, JSON.stringify(command));
  const redacted = redactWhilePaused({
    ok: true,
    value: { password: SECRET },
    state: { url: "https://login.example.test/?p=" + SECRET, title: SECRET, canGoBack: false, canGoForward: false },
    elapsedMs: 3,
  } as never);
  assert.deepEqual(redacted, { ok: true, elapsedMs: 3 });
  const held = redactWhilePaused({
    ok: false,
    error: { code: "account_action_requires_user", message: "Sign in to " + SECRET },
    accountAction: { challengeId: "c".repeat(32), kind: "account-form-submit", origin: "https://login.example.test", target: "Sign in " + SECRET, step: "click" },
    elapsedMs: 2,
  } as never);
  assert.equal(held.accountAction?.target, "", "the held step keeps its challenge but not its page label");
  assert.equal(held.error?.code, "account_action_requires_user");
  assert.doesNotMatch(JSON.stringify(held), /synthetic-Secret/u);
});

// A minimal DOM for the page-side resolver: enough to tell real password inputs from lookalikes.
function fakeElement(fields: {
  tagName?: string;
  type?: string;
  attributeType?: string | null;
  disabled?: boolean;
  readOnly?: boolean;
  hidden?: boolean;
  attributes?: Record<string, string>;
}) {
  const attributes: Record<string, string | null> = { type: fields.attributeType ?? fields.type ?? null, ...fields.attributes };
  return {
    tagName: fields.tagName ?? "INPUT",
    type: fields.type ?? "text",
    disabled: fields.disabled ?? false,
    readOnly: fields.readOnly ?? false,
    id: attributes.id ?? "",
    labels: [] as unknown[],
    offsetWidth: fields.hidden ? 0 : 120,
    offsetHeight: fields.hidden ? 0 : 20,
    getAttribute: (name: string) => attributes[name] ?? null,
    getClientRects: () => (fields.hidden ? [] : [{}]),
  };
}

function resolveIn(elements: Record<string, ReturnType<typeof fakeElement>[]>, selector: string | null) {
  const document = { querySelectorAll: (query: string) => elements[query] ?? [] };
  const getComputedStyle = () => ({ display: "block", visibility: "visible" });
  // The same source Main sends through CDP, run against the fake DOM.
  const run = new Function("document", "getComputedStyle", `return (${RESOLVE_CREDENTIAL_FIELD_SOURCE});`)(
    document,
    getComputedStyle,
  ) as (selector: string | null, returnElement: boolean) => unknown;
  return run(selector, false);
}

test("the page-side resolver accepts only one visible, enabled, real password input", () => {
  const defaultQuery = 'input[type="password" i]';
  const password = fakeElement({ type: "password", attributes: { "aria-label": "Account password" } });
  assert.deepEqual(resolveIn({ [defaultQuery]: [password] }, null), { ok: true, label: "Account password" });
  assert.deepEqual(resolveIn({ "#password": [password] }, "#password"), { ok: true, label: "Account password" });
  // A lookalike text field named "password" never receives the secret.
  const lookalike = fakeElement({ type: "text", attributes: { id: "password", name: "password" } });
  assert.deepEqual(resolveIn({ "#password": [lookalike] }, "#password"), { ok: false, reason: "not_password" });
  // A text input that only claims type=password in its attribute is still refused.
  const spoof = fakeElement({ type: "text", attributeType: "password" });
  assert.deepEqual(resolveIn({ "#spoof": [spoof] }, "#spoof"), { ok: false, reason: "not_password" });
  const textarea = fakeElement({ tagName: "TEXTAREA", type: "password" });
  assert.deepEqual(resolveIn({ "#area": [textarea] }, "#area"), { ok: false, reason: "not_password" });
  assert.deepEqual(resolveIn({ [defaultQuery]: [password, password] }, null), { ok: false, reason: "ambiguous" });
  assert.deepEqual(resolveIn({}, null), { ok: false, reason: "not_found" });
  assert.deepEqual(resolveIn({ "#p": [fakeElement({ type: "password", hidden: true })] }, "#p"), { ok: false, reason: "hidden" });
  assert.deepEqual(resolveIn({ "#p": [fakeElement({ type: "password", disabled: true })] }, "#p"), { ok: false, reason: "unavailable" });
  assert.deepEqual(resolveIn({ "#p": [fakeElement({ type: "password", readOnly: true })] }, "#p"), { ok: false, reason: "unavailable" });
});

// The control-browser bootstrap cell the agent actually sends. If the cell check refused the
// member, the runtime would deny the whole node_repl call before Main could show the prompt.
test("an agent browser cell that requests a credential fill passes the browser cell checks", () => {
  const code = [
    "const browserPluginRoot = process.env.ORVLET_PLUGIN_ROOT;",
    "if (!browserPluginRoot) {",
    '  throw new Error("Browser plugin root is unavailable in the node_repl host");',
    "}",
    'const { join } = await import("node:path");',
    'const { pathToFileURL } = await import("node:url");',
    'const browserClientUrl = pathToFileURL(join(browserPluginRoot, "scripts", "browser-client.mjs")).href;',
    "const { setupBrowserRuntime } = await import(browserClientUrl);",
    "await setupBrowserRuntime({ globals: globalThis });",
    'const browser = await agent.browsers.get("iab");',
    "const tab = await browser.tabs.selected();",
    'const result = await tab.requestCredentialFill({ selector: "#password" });',
    "nodeRepl.write(JSON.stringify(result));",
  ].join("\n");
  assert.equal(inspectBrowserPrivatePathCell(code).ok, true);
  assert.equal(inspectBrowserSiteCell(code).ok, true);
});

test("the user's Chrome refuses a credential fill as unsupported before any tab is touched", async () => {
  const { UNSUPPORTED_USER_CHROME_COMMANDS, unsupported } = await import(
    "../packages/desktop/src/main/realChrome/userChromeSupport.js"
  );
  assert.equal(UNSUPPORTED_USER_CHROME_COMMANDS.has("requestCredentialFill"), true);
  assert.deepEqual(unsupported("requestCredentialFill").error, {
    code: "capability_unsupported",
    message: "Credential fill is available only in the Orvlet browser.",
    sideEffect: "none",
  });
});

test("agent-supplied script is recognized, and Orvlet's own page helpers are not", () => {
  const cases: Array<[BrowserCommand, ReturnType<typeof agentScriptReach>]> = [
    [{ method: "evaluate", expression: "1" }, "document"],
    [{ method: "playwright", action: { name: "evaluate", expression: "1", expressionKind: "string" } }, "document"],
    [{ method: "playwright", action: { name: "locator", selector: "#a", operation: "evaluate", expression: "(e) => e.id", expressionKind: "function" } }, "document"],
    [{ method: "playwright", action: { name: "locator", selector: "iframe >> internal:control=enter-frame >> body", operation: "evaluate", expression: "(e) => e.id", expressionKind: "function" } }, "any-frame"],
    [{ method: "playwright", action: { name: "locator", selector: "#a", operation: "click" } }, undefined],
    [{ method: "playwright", action: { name: "domSnapshot" } }, undefined],
    [{ method: "snapshot" }, undefined],
    [{ method: "click", selector: "#a" } as BrowserCommand, undefined],
  ];
  for (const [command, reach] of cases) assert.equal(agentScriptReach(command), reach, JSON.stringify(command));
});

test("agent script on the site refuses the request; the pause covers tabs of the same profile only", async () => {
  const { controller, prompts } = controllerWithPresenter();
  const tainted = fakePort({ agentScriptReachedOrigin: (origin) => origin === "https://login.example.test" });
  const refused = await controller.request({ tabId: "tab-a", windowId: 7, selector: undefined, port: tainted.port });
  assert.equal(refused.error?.code, "credential_fill_refused");
  assert.match(refused.error?.message ?? "", /ran its own page scripts/u);
  assert.equal(prompts.length, 0);
  let taintedLater = false;
  const { port, state } = fakePort({ profileKey: () => "profile-1", agentScriptReachedOrigin: () => taintedLater });
  const pending = controller.request({ tabId: "tab-a", windowId: 7, selector: undefined, port });
  await nextTick();
  taintedLater = true;
  assert.deepEqual(await controller.submit(7, { requestId: "request-1", value: SECRET }), { filled: false });
  assert.match((await pending).error?.message ?? "", /ran its own page scripts/u);
  assert.deepEqual(state.filled, [], "script that ran while the prompt was open refuses the fill");
  const clean = fakePort({ profileKey: () => "profile-1" });
  const second = controller.request({ tabId: "tab-a", windowId: 7, selector: undefined, port: clean.port });
  await nextTick();
  assert.deepEqual(await controller.submit(7, { requestId: "request-2", value: SECRET }), { filled: true });
  await second;
  assert.equal(controller.isPaused("tab-b", "profile-1"), true, "another tab of the same profile is paused");
  assert.equal(controller.isPaused("tab-b", undefined), true, "a tab of unknown profile is paused");
  assert.equal(controller.isPaused("tab-c", "profile-2"), false, "another profile is not paused");
  assert.equal(controller.pausedOrigin("tab-b"), undefined, "only the filled tab reports the filled origin");
  const other = await controller.request({ tabId: "tab-b", windowId: 7, selector: undefined, port: fakePort({ profileKey: () => "profile-1" }).port });
  assert.equal(other.error?.code, "browser_access_paused");
});
