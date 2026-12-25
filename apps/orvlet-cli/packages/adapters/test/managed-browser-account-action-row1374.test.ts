// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/managed-browser-account-action-row1374.test.ts
// specs/browser-account-actions-v153-row-1374.md, "The CLI's headless browser": the managed CDP
// backend of `orvlet --browser-use=headless` holds account steps before they act, in a real headless
// Chromium, through the same port the agent's broker uses. Pages come from a loopback server; what
// reached the server (form submissions) is the evidence that a step ran or did not.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import type { BrowserCommand, BrowserCommandResult, BrowserSnapshot } from "@orvlet/contracts";
import {
  createManagedCdpBrowserRuntime,
  resolveInstalledBrowserExecutable,
  type ManagedCdpBrowserRuntime,
} from "../src/browser/index.ts";
import { loadPlaywrightChromium } from "../src/browser/executable.ts";

const PAGES: Record<string, { html: string; headers?: Record<string, string> }> = {
  "/login": {
    html: `<title>Sign in</title>
      <form id="login" action="/session">
        <label for="user">Email</label><input id="user" name="username" type="email">
        <label for="pw">Password</label><input id="pw" name="password" type="password">
        <button id="go" type="submit">Sign in</button>
      </form>
      <form id="search" action="/search"><input id="q" name="q" aria-label="Search"><button id="find">Search</button></form>`,
  },
  "/account/password": {
    html: `<title>Change password</title>
      <form id="change" action="/account/password/save">
        <input id="current" name="current" autocomplete="current-password" type="text" placeholder="Current password">
        <input id="next" name="next" autocomplete="new-password" type="text" placeholder="New password">
        <button id="save">Change password</button>
      </form>`,
  },
  "/verify": {
    html: `<title>Verify</title><form action="/verified"><input id="code" name="code" autocomplete="one-time-code" aria-label="Verification code"></form>
      <form action="/paid"><input id="card" name="card" autocomplete="cc-number" aria-label="Card number"></form>`,
  },
  "/spa": {
    html: `<title>App</title><input id="secret" type="password" aria-label="Password"><div id="continue" role="button" tabindex="0">Continue</div>`,
  },
  "/plain": {
    html: `<title>Plain</title><form action="/search"><input id="q" name="q" aria-label="Search"><button id="find">Search</button></form>`,
  },
  "/csp-login": {
    html: `<title>Strict</title><form action="/session"><input id="user" name="username" type="email" aria-label="Email"><input id="pw" name="password" type="password" aria-label="Password"><button id="go">Sign in</button></form>`,
    headers: { "content-security-policy": "default-src 'none'; script-src 'none'; style-src 'none'" },
  },
};

let server: Server;
let origin = "";
const hits: Array<{ path: string; query: Record<string, string> }> = [];
let runtime: ManagedCdpBrowserRuntime | undefined;
let skipReason: string | undefined;

function hitsOn(path: string) {
  return hits.filter((hit) => hit.path === path);
}

before(async () => {
  try {
    resolveInstalledBrowserExecutable(await loadPlaywrightChromium());
  } catch (error) {
    skipReason = `No Chrome or Chromium on this machine: ${error instanceof Error ? error.message : String(error)}`;
    return;
  }
  server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    hits.push({ path: url.pathname, query: Object.fromEntries(url.searchParams) });
    const page = PAGES[url.pathname];
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", ...page?.headers });
    response.end(`<!doctype html><html><body>${page?.html ?? `<title>Done</title><p>${url.pathname}</p>`}</body></html>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  runtime = createManagedCdpBrowserRuntime({ closeTimeoutMs: 5_000, loadPlaywright: loadPlaywrightChromium });
});

after(async () => {
  await runtime?.close();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function exec(
  command: BrowserCommand,
  options: { approval?: string; sessionId?: string } = {},
): Promise<BrowserCommandResult> {
  const sessionId = options.sessionId ?? "task-a";
  const [browser] = await runtime!.browserControlPort.list({ sessionId });
  return runtime!.browserControlPort.execute({
    browserId: browser!.id,
    browserGeneration: browser!.generation,
    sessionId,
    command,
    ...(options.approval ? { accountActionApproval: { challengeId: options.approval } } : {}),
  });
}

async function open(path: string, sessionId?: string, tabId?: string): Promise<Map<string, BrowserSnapshot["elements"][number]>> {
  const opened = await exec({ method: "navigate", url: `${origin}${path}`, ...(tabId ? { tabId } : {}) }, { sessionId });
  assert.equal(opened.ok, true, JSON.stringify(opened.error));
  const snap = await exec({ method: "snapshot", ...(tabId ? { tabId } : {}) }, { sessionId });
  assert.equal(snap.ok, true, JSON.stringify(snap.error));
  return new Map((snap.snapshot?.elements ?? []).map((element) => [element.attributes?.id ?? "", element]));
}

function refOf(elements: Map<string, BrowserSnapshot["elements"][number]>, id: string): string {
  const element = elements.get(id);
  assert.ok(element, `no element #${id}`);
  return element.ref;
}

function assertHeld(result: BrowserCommandResult, kind: string, step: string, target?: string) {
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, "account_action_requires_user", JSON.stringify(result.error));
  assert.equal(result.error?.sideEffect, "none");
  assert.equal(result.accountAction?.kind, kind);
  assert.equal(result.accountAction?.step, step);
  assert.equal(result.accountAction?.origin, origin);
  if (target !== undefined) assert.equal(result.accountAction?.target, target);
  assert.match(result.accountAction?.challengeId ?? "", /^[A-Za-z0-9_-]{16,64}$/u);
  return result.accountAction!.challengeId;
}

function assertStale(result: BrowserCommandResult) {
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, "account_action_stale", JSON.stringify(result.error));
  assert.equal(result.error?.message, "The page changed after you approved this account step, so it was not done.");
}

test("typing a password is held; it runs once after the user's approval and the approval cannot be reused", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const page = await open("/login");
  assert.equal((await exec({ method: "fill", ref: refOf(page, "user"), value: "ada@example.test" })).ok, true);
  const fill = { method: "fill", ref: refOf(page, "pw"), value: "correct horse" } as const;
  const held = await exec(fill);
  const challengeId = assertHeld(held, "password-field", "type into", "Password");
  assert.ok(!JSON.stringify(held).includes("correct horse"), "the held result never carries the typed value");

  // The user allows this one step: the broker sends the same command with the challenge id.
  assert.equal((await exec(fill, { approval: challengeId })).ok, true);
  assertStale(await exec(fill, { approval: challengeId }));

  // Submitting is its own account step; once allowed, the server sees what was typed.
  const submit = { method: "click", ref: refOf(page, "go") } as const;
  const submitChallenge = assertHeld(await exec(submit), "account-form-submit", "click", "Sign in");
  assert.equal(hitsOn("/session").length, 0, "nothing was submitted before the approval");
  assert.equal((await exec(submit, { approval: submitChallenge })).ok, true);
  await exec({ method: "playwright", action: { name: "waitForURL", url: `${origin}/session**` } });
  assert.deepEqual(hitsOn("/session").at(-1)?.query, { username: "ada@example.test", password: "correct horse" });
});

test("a held step that is not approved never acts: the field stays empty and the form is not sent", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const before = hitsOn("/session").length;
  const page = await open("/login");
  assert.equal((await exec({ method: "fill", ref: refOf(page, "user"), value: "grace@example.test" })).ok, true);
  assertHeld(await exec({ method: "type", ref: refOf(page, "pw"), text: "hunter2" }), "password-field", "type into");
  assertHeld(await exec({ method: "press", ref: refOf(page, "pw"), key: "a" }), "password-field", "type into");
  // Enter in the form, by ref and on the focused field; a click by point on the button.
  assertHeld(await exec({ method: "press", ref: refOf(page, "user"), key: "Enter" }), "account-form-submit", "press Enter in");
  assert.equal((await exec({ method: "click", ref: refOf(page, "user") })).ok, true, "clicking into a text field only focuses it");
  assertHeld(await exec({ method: "cuaKeypress", keys: ["Enter"] }), "account-form-submit", "press Enter in");
  const go = page.get("go")!;
  const point = { x: go.rect.x + go.rect.width / 2, y: go.rect.y + go.rect.height / 2 };
  const byPoint = assertHeld(await exec({ method: "click", ...point }), "account-form-submit", "click", "Sign in");
  assert.equal(hitsOn("/session").length, before, "no sign-in reached the server");
  // Allowing only the submit sends the form without the password the agent was refused.
  assert.equal((await exec({ method: "click", ...point }, { approval: byPoint })).ok, true);
  await exec({ method: "playwright", action: { name: "waitForURL", url: `${origin}/session**` } });
  assert.deepEqual(hitsOn("/session").at(-1)?.query, { username: "grace@example.test", password: "" });
});

test("ordinary steps on an account page are not held", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const page = await open("/login");
  assert.equal((await exec({ method: "fill", ref: refOf(page, "q"), value: "docs" })).ok, true);
  assert.equal((await exec({ method: "press", ref: refOf(page, "pw"), key: "Tab" })).ok, true, "Tab only moves focus");
  assert.equal((await exec({ method: "click", ref: refOf(page, "find") })).ok, true, "a form without a sensitive field");
  await exec({ method: "playwright", action: { name: "waitForURL", url: `${origin}/search**` } });
  assert.deepEqual(hitsOn("/search").at(-1)?.query, { q: "docs" });
});

test("a password change stays with the user: new password, Save and an unmatched locator are held", async (t) => {
  if (skipReason) return t.skip(skipReason);
  await open("/account/password");
  const next = { method: "playwright", action: { name: "locator", selector: "#next", operation: "fill", value: "n3w-secret" } } as const;
  const nextChallenge = assertHeld(await exec(next), "password-field", "type into", "New password");
  assertHeld(
    await exec({ method: "playwright", action: { name: "locator", selector: "#current", operation: "fill", value: "old" } }),
    "password-field",
    "type into",
    "Current password",
  );
  const save = { method: "playwright", action: { name: "locator", selector: "#save", operation: "click" } } as const;
  assertHeld(await exec(save), "account-form-submit", "click", "Change password");
  // Several matches are judged by the page as a whole, never less strictly.
  assertHeld(
    await exec({ method: "playwright", action: { name: "locator", selector: "input", operation: "fill", value: "x" } }),
    "account-form-submit",
    "act on",
  );
  assert.equal(hitsOn("/account/password/save").length, 0, "the password was not changed");
  // An approval is for that exact command: a different value is refused and nothing is typed.
  assertStale(
    await exec(
      { method: "playwright", action: { name: "locator", selector: "#next", operation: "fill", value: "other" } },
      { approval: nextChallenge },
    ),
  );
});

test("verification code and card fields are held", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const page = await open("/verify");
  assertHeld(await exec({ method: "fill", ref: refOf(page, "code"), value: "123456" }), "verification-code-field", "type into", "Verification code");
  assertHeld(await exec({ method: "fill", ref: refOf(page, "card"), value: "4242" }), "payment-card-field", "type into", "Card number");
});

test("a button without a form is held while the page shows a password field", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const page = await open("/spa");
  // A control without a label is named by its id (labels are only shown, never trusted).
  assertHeld(await exec({ method: "click", ref: refOf(page, "continue") }), "account-form-submit", "click", "continue");
});

test("page scripts are held on an account page and run elsewhere", async (t) => {
  if (skipReason) return t.skip(skipReason);
  await open("/login");
  assertHeld(await exec({ method: "evaluate", expression: "document.title" }), "page-script-on-account-page", "run a page script on");
  assertHeld(
    await exec({ method: "playwright", action: { name: "evaluate", expression: "() => document.title", expressionKind: "function" } }),
    "page-script-on-account-page",
    "run a page script on",
  );
  await open("/plain");
  const plain = await exec({ method: "evaluate", expression: "document.title" });
  assert.equal(plain.ok, true);
  assert.equal(plain.value, "Plain");
});

test("classification works on a page whose Content Security Policy forbids scripts", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const page = await open("/csp-login");
  assertHeld(await exec({ method: "fill", ref: refOf(page, "pw"), value: "x" }), "password-field", "type into", "Password");
  assertHeld(await exec({ method: "click", ref: refOf(page, "go") }), "account-form-submit", "click", "Sign in");
  assertHeld(await exec({ method: "evaluate", expression: "1" }), "page-script-on-account-page", "run a page script on");
  assert.equal((await exec({ method: "fill", ref: refOf(page, "user"), value: "ada@example.test" })).ok, true);
});

test("an approval is bound to the document, the task and the tab", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const next = { method: "playwright", action: { name: "locator", selector: "#next", operation: "fill", value: "n3w" } } as const;
  // The page was loaded again after the user allowed the step.
  await open("/account/password");
  const reloaded = assertHeld(await exec(next), "password-field", "type into");
  await open("/account/password");
  assertStale(await exec(next, { approval: reloaded }));
  // Another task on the same page cannot use this task's approval.
  const mine = assertHeld(await exec(next), "password-field", "type into");
  await open("/account/password", "task-b");
  assertStale(await exec(next, { approval: mine, sessionId: "task-b" }));
  // Another tab of the same task cannot use it either.
  const tabChallenge = assertHeld(await exec(next), "password-field", "type into");
  const created = await exec({ method: "newTab" });
  const otherTab = created.tab?.tabId;
  assert.ok(otherTab);
  await open("/account/password", undefined, otherTab);
  assertStale(await exec({ ...next, tabId: otherTab }, { approval: tabChallenge }));
  assert.equal(hitsOn("/account/password/save").length, 0);
});
